const logger = require('#logger');
const { ValidationError } = require('#errorHandler');

const API_URL = 'https://api.rule34.xxx';
const USER_AGENT = 'LP_Bot (bot Discord)';
const TIMEOUT_MS = 15_000;
// 9 images par message : on reste sous la limite de taille d'une requête Discord
const MAX_IMAGE_BYTES = 2.5 * 1024 * 1024;
const POOL_SIZE = 200;
const IMAGE_EXT = /\.(jpe?g|png|webp)$/i;

/**
 * Contenu impliquant des mineurs : interdit par Discord et par la loi, y compris en dessin.
 * Volontairement large (mieux vaut écarter une image de trop). Ne pas assouplir.
 */
const BLOCKED_TAG = /(^|[_(-])(loli\w*|shota\w*|toddler\w*|cubs?|child\w*|kids?|kindergarten\w*|infants?|bab(y|ies)|underaged?|minors?|pre-?teens?|teen\w*|young\w*|elementary|middle_school\w*|age_regression|aged?_down)(?=$|[_):-])/i;
const QUERY_EXCLUSIONS = ['-loli', '-shota', '-child', '-young', '-underage', '-video', '-animated'];

/**
 * "Nom De L'Artiste" → tag Rule34 ("nom_de_l'artiste").
 * @returns {string|null} null si le nom est inutilisable comme tag
 */
function toTag(name) {
	const tag = String(name).trim().toLowerCase().replace(/\s+/g, '_');
	if (!tag || tag.length > 100 || /^[-~]/.test(tag) || /[*{}]/.test(tag)) return null;
	return tag;
}

/** Tag → nom lisible ("some_artist_(artist)" → "some artist") */
function toDisplayName(tag) {
	return tag.replace(/_\(artist\)$/, '').replaceAll('_', ' ');
}

async function request(url) {
	return fetch(url, {
		headers: { 'User-Agent': USER_AGENT },
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
}

function isRule34Url(value) {
	try {
		const url = new URL(value);
		return url.protocol === 'https:' && (url.hostname === 'rule34.xxx' || url.hostname.endsWith('.rule34.xxx'));
	} catch {
		return false;
	}
}

/** Garde uniquement les images fixes, sans tag interdit. */
function isUsablePost(post) {
	if (typeof post?.tags !== 'string' || !post.tags.trim()) return false;
	if (post.tags.trim().split(/\s+/).some((tag) => BLOCKED_TAG.test(tag))) return false;
	return IMAGE_EXT.test(post.file_url ?? '') && isRule34Url(post.file_url);
}

/**
 * Posts les mieux notés d'un artiste, filtrés.
 * @param {string} tag
 * @returns {Promise<object[]>}
 */
async function searchPosts(tag) {
	const userId = process.env.RULE34_USER_ID;
	const apiKey = process.env.RULE34_API_KEY;
	if (!userId || !apiKey) {
		throw new ValidationError('`RULE34_USER_ID` et `RULE34_API_KEY` ne sont pas configurés sur le bot.');
	}

	const params = new URLSearchParams({
		page: 'dapi',
		s: 'post',
		q: 'index',
		json: '1',
		limit: String(POOL_SIZE),
		tags: [tag, 'sort:score', ...QUERY_EXCLUSIONS].join(' '),
		user_id: userId,
		api_key: apiKey,
	});

	let body;
	try {
		const response = await request(`${API_URL}/index.php?${params}`);
		if (!response.ok) throw new Error(`HTTP ${response.status}`);
		body = await response.text();
	} catch (error) {
		// Ne jamais logger l'URL : elle contient la clé API
		logger.warn(`Rule34 : recherche "${tag}" impossible : ${error.message}`);
		throw new ValidationError(`Rule34 ne répond pas (${error.message}). Réessaie dans un instant.`);
	}

	// Aucun résultat = corps vide
	if (!body.trim()) return [];

	let data;
	try {
		data = JSON.parse(body);
	} catch {
		data = null;
	}
	if (!Array.isArray(data)) {
		// L'API répond 200 avec un message en cas d'erreur (clé invalide, recherche en panne…)
		const reason = typeof data === 'string' ? data : data?.message;
		logger.warn(`Rule34 : réponse inattendue pour "${tag}" : ${reason ?? 'format inconnu'}`);
		throw new ValidationError('Rule34 a refusé la recherche. Vérifie la clé API et l\'ID utilisateur.');
	}
	return data.filter(isUsablePost);
}

/**
 * Tags proches d'un nom, pour aider quand un artiste est introuvable.
 * @returns {Promise<string[]>}
 */
async function suggestTags(tag) {
	try {
		const response = await request(`${API_URL}/autocomplete.php?${new URLSearchParams({ q: tag })}`);
		const data = await response.json();
		return data.map((item) => item.value).filter((value) => typeof value === 'string').slice(0, 5);
	} catch {
		return [];
	}
}

/**
 * Télécharge l'image d'un post (version réduite si elle existe).
 * @returns {Promise<{ buffer: Buffer, extension: string }|null>} null si inutilisable
 */
async function downloadImage(post) {
	const candidates = [post.sample_url, post.file_url]
		.filter((url, i, all) => url && IMAGE_EXT.test(url) && isRule34Url(url) && all.indexOf(url) === i);

	for (const url of candidates) {
		try {
			const response = await request(url);
			const type = response.headers.get('content-type') ?? '';
			const size = Number(response.headers.get('content-length') ?? 0);
			if (!response.ok || !type.startsWith('image/') || size > MAX_IMAGE_BYTES) {
				await response.body?.cancel();
				continue;
			}
			const buffer = Buffer.from(await response.arrayBuffer());
			if (buffer.length === 0 || buffer.length > MAX_IMAGE_BYTES) continue;
			return { buffer, extension: url.match(IMAGE_EXT)[1].toLowerCase() };
		} catch (error) {
			logger.debug(`Rule34 : image ${post.id} ignorée : ${error.message}`);
		}
	}
	return null;
}

function shuffle(items) {
	const result = [...items];
	for (let i = result.length - 1; i > 0; i--) {
		const j = Math.floor(Math.random() * (i + 1));
		[result[i], result[j]] = [result[j], result[i]];
	}
	return result;
}

/**
 * Mélange les posts en plaçant les variantes d'une même image (même parent) à la fin.
 */
function orderPosts(posts) {
	const families = new Set();
	const first = [];
	const variants = [];
	for (const post of shuffle(posts)) {
		const family = Number(post.parent_id) || post.id;
		(families.has(family) ? variants : first).push(post);
		families.add(family);
	}
	return [...first, ...variants];
}

/**
 * Source d'images d'un artiste : chaque appel à next() donne des images différentes,
 * puis repart du début quand tout a été montré.
 */
class ImagePicker {
	constructor(posts) {
		this.posts = posts;
		this.queue = orderPosts(posts);
	}

	async next(count) {
		if (this.queue.length < count) this.queue = orderPosts(this.posts);
		const images = [];
		while (images.length < count && this.queue.length > 0) {
			const batch = this.queue.splice(0, count - images.length);
			const downloaded = await Promise.all(batch.map(downloadImage));
			images.push(...downloaded.filter(Boolean));
		}
		return images;
	}
}

module.exports = { toTag, toDisplayName, searchPosts, suggestTags, isUsablePost, ImagePicker };
