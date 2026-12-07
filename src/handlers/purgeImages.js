const {
	ActionRowBuilder,
	AttachmentBuilder,
	ButtonBuilder,
	ButtonStyle,
	ChannelType,
	PermissionFlagsBits,
	RESTJSONErrorCodes,
	Routes,
	SnowflakeUtil,
} = require('discord.js');
const logger = require('../logger.js');

/**
 * Purge des anciens messages média d'un utilisateur (le propriétaire du bot).
 *
 * Étapes : liste des salons + threads (actifs et archivés) → parcours complet de
 * l'historique → rapport (dry-run) → suppression une par une après confirmation.
 * Le suivi se fait dans un MP, car le token d'une interaction expire après 15 min
 * alors qu'un scan complet peut durer bien plus longtemps.
 */

// Pause entre deux suppressions. discord.js gère déjà les 429 (il attend puis
// réessaie), cette pause évite simplement de taper en permanence dans la limite.
const DELETE_DELAY_MS = 1200;
const PROGRESS_INTERVAL_MS = 10_000;
const CONFIRM_TIMEOUT_MS = 10 * 60_000;

const MEDIA_EXT = /\.(png|jpe?g|gif|webp|bmp|avif|heic|mp4|mov|webm|mkv)$/i;
const MEDIA_URL = /https?:\/\/(?:[\w-]+\.)*(?:tenor\.com|giphy\.com|imgur\.com|redgifs\.com|gfycat\.com|cdn\.discordapp\.com|media\.discordapp\.net)\/\S+|https?:\/\/\S+\.(?:png|jpe?g|gif|webp|mp4|mov|webm)(?:\?\S*)?/i;
const MEDIA_EMBED_TYPES = new Set(['image', 'gifv', 'video']);

/** Purge en cours (une seule à la fois). */
let current = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Types de média trouvés dans un message (vide = rien à supprimer).
 * @param {import('discord.js').Message} message
 * @returns {string[]}
 */
function getMediaKinds(message) {
	const kinds = new Set();

	for (const attachment of message.attachments.values()) {
		if (/^(image|video)\//.test(attachment.contentType ?? '') || MEDIA_EXT.test(attachment.name ?? '')) {
			kinds.add('pièce jointe');
		}
	}

	for (const embed of message.embeds) {
		if (MEDIA_EMBED_TYPES.has(embed.data.type) || embed.image || embed.video) {
			kinds.add('embed');
		}
	}

	// Lien média dont l'embed n'a pas été généré ou a été masqué
	if (MEDIA_URL.test(message.content ?? '')) kinds.add('lien');

	return [...kinds];
}

/**
 * Ajoute tous les threads archivés (pagination complète) d'un salon.
 */
async function addArchivedThreads(channel, type, targets) {
	let before;
	for (;;) {
		const { threads, hasMore } = await channel.threads.fetchArchived(
			{ type, fetchAll: type === 'private', before, limit: 100 },
			false,
		);
		for (const thread of threads.values()) targets.set(thread.id, thread);
		// On passe une Date : avec cache=false, discord.js ne sait pas résoudre un thread en "before"
		const oldest = threads.last()?.archivedAt;
		if (!hasMore || !oldest) break;
		before = oldest;
	}
}

/**
 * Liste les salons et threads à parcourir.
 * @param {import('discord.js').Guild} guild
 * @param {import('discord.js').GuildBasedChannel|null} onlyChannel
 * @param {string[]} skipped Raisons des salons ignorés
 * @param {Set<string>} excludedCategories ID des catégories à ignorer entièrement
 */
async function collectTargets(guild, onlyChannel, skipped, excludedCategories) {
	const targets = new Map();

	if (onlyChannel?.isThread()) {
		targets.set(onlyChannel.id, onlyChannel);
		return [...targets.values()];
	}

	const bases = onlyChannel
		? [onlyChannel]
		: [...(await guild.channels.fetch()).values()]
			.filter((channel) => channel && !excludedCategories.has(channel.parentId));

	for (const channel of bases) {
		if (channel.isTextBased()) targets.set(channel.id, channel);
		if (!channel.threads) continue;

		const types = channel.type === ChannelType.GuildText ? ['public', 'private'] : ['public'];
		for (const type of types) {
			try {
				await addArchivedThreads(channel, type, targets);
			} catch (error) {
				skipped.push(`#${channel.name} (threads ${type === 'private' ? 'privés' : 'publics'} archivés : ${error.message})`);
			}
		}
	}

	const { threads: active } = await guild.channels.fetchActiveThreads();
	for (const thread of active.values()) {
		if (excludedCategories.has(thread.parent?.parentId)) continue;
		if (!onlyChannel || thread.parentId === onlyChannel.id) targets.set(thread.id, thread);
	}

	return [...targets.values()];
}

/**
 * Parcourt l'historique d'un salon, du plus récent au plus ancien.
 */
async function scanChannel(channel, state) {
	const { ownerId, since, until } = state.filters;
	let before = until ? SnowflakeUtil.generate({ timestamp: until }).toString() : undefined;

	while (!state.aborted) {
		// cache: false → les messages parcourus ne restent pas en RAM
		const batch = await channel.messages.fetch({ limit: 100, before, cache: false });
		if (batch.size === 0) return;

		for (const message of batch.values()) {
			if (since && message.createdTimestamp < since) return;
			state.scanned++;
			if (message.author?.id !== ownerId) continue;

			const kinds = getMediaKinds(message);
			if (kinds.length > 0) {
				state.matches.push({
					channelId: channel.id,
					channelName: channel.name,
					messageId: message.id,
					createdAt: message.createdTimestamp,
					kinds,
				});
			}
		}

		if (batch.size < 100) return;
		before = batch.last().id;
	}
}

/**
 * Parcourt tous les salons et threads, un par un.
 */
async function scanAll(targets, state, me) {
	for (const target of targets) {
		if (state.aborted) return;
		state.channelIndex++;
		state.channelLabel = `#${target.name}`;

		const perms = target.permissionsFor(me);
		if (!perms?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.ReadMessageHistory])) {
			state.skipped.push(`#${target.name} (pas accès à l'historique)`);
			continue;
		}

		const before = state.scanned;
		try {
			await scanChannel(target, state);
		} catch (error) {
			state.skipped.push(`#${target.name} (${error.message})`);
			logger.warn(`Purge : salon ${target.id} ignoré : ${error.message}`);
		}
		logger.debug(`Purge : #${target.name} terminé (${state.scanned - before} messages, ${state.matches.length} trouvés au total)`);
	}
}

function formatProgress(state) {
	const n = (value) => value.toLocaleString('fr-CH');
	if (state.phase === 'scan') {
		return [
			`🔎 **Analyse** — salon ${state.channelIndex}/${state.channelTotal} : ${state.channelLabel ?? '…'}`,
			`Messages parcourus : ${n(state.scanned)} · Trouvés : ${n(state.matches.length)}`,
		].join('\n');
	}
	const done = state.deleted + state.alreadyGone + state.notMine + state.failed;
	return [
		`🗑️ **Suppression** — ${n(done)}/${n(state.matches.length)} (reste ${n(state.matches.length - done)})`,
		`Supprimés : ${n(state.deleted)} · Déjà supprimés : ${n(state.alreadyGone)} · Erreurs : ${n(state.failed)}`
			+ (state.verifyAuthor ? ` · Pas à toi (ignorés) : ${n(state.notMine)}` : ''),
		`Salon en cours : ${state.channelLabel ?? '…'}`,
	].join('\n');
}

/**
 * Rapport de la simulation : résumé texte + CSV complet en pièce jointe.
 */
function buildReport(state, guildId) {
	const { matches, skipped } = state;
	const perChannel = new Map();
	for (const match of matches) perChannel.set(match.channelName, (perChannel.get(match.channelName) ?? 0) + 1);

	const top = [...perChannel.entries()].sort((a, b) => b[1] - a[1]);
	const lines = top.slice(0, 15).map(([name, count]) => `• #${name} : ${count}`);
	if (top.length > 15) lines.push(`• … et ${top.length - 15} autre(s) salon(s)`);

	const dates = matches.map((m) => m.createdAt);
	const day = (ts) => `<t:${Math.floor(ts / 1000)}:d>`;
	const range = matches.length ? `Du ${day(Math.min(...dates))} au ${day(Math.max(...dates))}` : '';

	let content = [
		`📋 **Rapport** — ${matches.length} message(s) média trouvé(s) dans ${perChannel.size} salon(s)`,
		`Messages parcourus : ${state.scanned.toLocaleString('fr-CH')} · Salons/threads : ${state.channelTotal}`,
		range,
		...lines,
		skipped.length ? `\n⚠️ ${skipped.length} salon(s) ignoré(s) (détail dans le CSV)` : '',
	].filter(Boolean).join('\n');
	if (content.length > 1900) content = `${content.slice(0, 1900)}\n…`;

	const csvRows = [['salon', 'date', 'type', 'lien']];
	for (const m of [...matches].sort((a, b) => a.createdAt - b.createdAt)) {
		csvRows.push([
			m.channelName,
			new Date(m.createdAt).toISOString(),
			m.kinds.join(' + '),
			`https://discord.com/channels/${guildId}/${m.channelId}/${m.messageId}`,
		]);
	}
	for (const reason of skipped) csvRows.push(['IGNORÉ', '', reason, '']);

	const csv = csvRows.map((row) => row.map((cell) => `"${String(cell).replaceAll('"', '""')}"`).join(';')).join('\n');
	// BOM pour qu'Excel lise correctement les accents
	const file = new AttachmentBuilder(Buffer.from(`\uFEFF${csv}`, 'utf8'), { name: 'purge-images.csv' });

	return { content, files: [file] };
}

/**
 * Supprime les messages un par un (bulkDelete refuse les messages de plus de 14 jours).
 * Si state.verifyAuthor est vrai, chaque message est relu avant suppression et ignoré
 * s'il n'appartient pas à state.filters.ownerId (protection contre un CSV erroné).
 */
async function deleteMatches(state, targetsById = new Map()) {
	const { rest } = state.client;
	const byChannel = new Map();
	for (const match of state.matches) {
		if (!byChannel.has(match.channelId)) byChannel.set(match.channelId, []);
		byChannel.get(match.channelId).push(match);
	}

	for (const [channelId, matches] of byChannel) {
		if (state.aborted) return;
		state.channelLabel = `#${matches[0].channelName}`;
		let channel = targetsById.get(channelId) ?? null;
		let unarchived = false;

		for (const match of matches) {
			if (state.aborted) break;
			const route = Routes.channelMessage(channelId, match.messageId);
			try {
				if (state.verifyAuthor) {
					const raw = await rest.get(route);
					if (raw.author?.id !== state.filters.ownerId) {
						state.notMine++;
						continue;
					}
				}
				await rest.delete(route);
				state.deleted++;
			} catch (error) {
				if (error.code === RESTJSONErrorCodes.InvalidActionOnArchivedThread && !unarchived) {
					// Thread archivé : on le désarchive le temps de la suppression, puis on réessaie
					try {
						channel ??= await state.client.channels.fetch(channelId);
						await channel.setArchived(false, 'Purge des anciens médias');
						unarchived = true;
						await rest.delete(route);
						state.deleted++;
					} catch (retryError) {
						state.failed++;
						state.errors.push(`${state.channelLabel} ${match.messageId} : ${retryError.message}`);
					}
				} else if (error.code === RESTJSONErrorCodes.UnknownMessage) {
					state.alreadyGone++;
				} else {
					state.failed++;
					state.errors.push(`${state.channelLabel} ${match.messageId} : ${error.message}`);
					logger.warn(`Purge : échec suppression ${channelId}/${match.messageId} : ${error.message}`);
				}
			}
			await sleep(DELETE_DELAY_MS);
		}

		if (unarchived) {
			await channel.setArchived(true, 'Purge des anciens médias terminée').catch(() => null);
		}
	}
}

function createState(interaction) {
	return {
		client: interaction.client,
		filters: { ownerId: interaction.user.id, since: null, until: null },
		phase: 'scan',
		aborted: false,
		verifyAuthor: false,
		scanned: 0,
		matches: [],
		skipped: [],
		errors: [],
		deleted: 0,
		alreadyGone: 0,
		notMine: 0,
		failed: 0,
		channelIndex: 0,
		channelTotal: 0,
		channelLabel: null,
	};
}

/**
 * Demande confirmation par bouton, puis supprime avec suivi en direct.
 * @returns {Promise<void>}
 */
async function confirmAndDelete(state, dmChannel, payload, targetsById) {
	const row = new ActionRowBuilder().addComponents(
		new ButtonBuilder().setCustomId('purge_confirm').setLabel(`Supprimer ${state.matches.length} message(s)`).setStyle(ButtonStyle.Danger),
		new ButtonBuilder().setCustomId('purge_cancel').setLabel('Annuler').setStyle(ButtonStyle.Secondary),
	);
	const confirmMessage = await dmChannel.send({
		...payload,
		content: `${payload.content}\n\n⚠️ Suppression **définitive**. Confirmer ? (10 min)`,
		components: [row],
	});

	const click = await confirmMessage.awaitMessageComponent({
		filter: (i) => i.user.id === state.filters.ownerId && ['purge_confirm', 'purge_cancel'].includes(i.customId),
		time: CONFIRM_TIMEOUT_MS,
	}).catch(() => null);

	if (!click || click.customId === 'purge_cancel') {
		if (click) await click.update({ components: [] }).catch(() => null);
		else await confirmMessage.edit({ components: [] }).catch(() => null);
		await dmChannel.send(click ? '❌ Annulé.' : '⌛ Pas de confirmation, annulé.');
		return;
	}
	await click.update({ components: [] });

	state.phase = 'delete';
	const progress = await dmChannel.send(formatProgress(state));
	const progressTimer = setInterval(() => {
		progress.edit({ content: formatProgress(state) }).catch(() => null);
	}, PROGRESS_INTERVAL_MS);

	try {
		await deleteMatches(state, targetsById);
	} finally {
		clearInterval(progressTimer);
	}

	const errorsPreview = state.errors.slice(0, 10).map((e) => `• ${e}`).join('\n');
	await progress.edit({
		content: [
			state.aborted ? '⏹️ **Suppression interrompue.**' : '✅ **Suppression terminée.**',
			formatProgress(state),
			errorsPreview ? `\nErreurs :\n${errorsPreview}` : '',
		].filter(Boolean).join('\n').slice(0, 2000),
	});
	logger.info(`Purge médias terminée : ${state.deleted} supprimés, ${state.alreadyGone} déjà absents, ${state.notMine} pas à toi, ${state.failed} erreurs`);
}

/**
 * Lance une purge. Ne lève pas d'erreur : tout est reporté dans le MP.
 * @param {object} options
 * @param {import('discord.js').ChatInputCommandInteraction} options.interaction
 * @param {boolean} options.dryRun
 * @param {import('discord.js').GuildBasedChannel|null} options.channel
 * @param {number|null} options.since Timestamp (ms) inclus
 * @param {number|null} options.until Timestamp (ms) exclu
 * @param {Set<string>} [options.excludedCategories] Catégories ignorées
 * @param {import('discord.js').Message} options.progressMessage Message MP de suivi
 */
async function runPurge({ interaction, dryRun, channel, since, until, progressMessage, excludedCategories = new Set() }) {
	const { guild, user } = interaction;
	const state = createState(interaction);
	state.filters.since = since;
	state.filters.until = until;
	current = state;

	try {
		logger.info(`Purge médias lancée par ${user.tag} (dry-run: ${dryRun})`);

		// 1. Salons et threads
		const targets = await collectTargets(guild, channel, state.skipped, excludedCategories);
		const targetsById = new Map(targets.map((t) => [t.id, t]));
		state.channelTotal = targets.length;
		await progressMessage.edit({ content: formatProgress(state) }).catch(() => null);

		// 2. Parcours de l'historique
		// Mise à jour à intervalle fixe : un gros salon peut prendre plusieurs minutes à lui seul
		const scanTimer = setInterval(() => {
			progressMessage.edit({ content: formatProgress(state) }).catch(() => null);
		}, PROGRESS_INTERVAL_MS);

		try {
			await scanAll(targets, state, guild.members.me);
		} finally {
			clearInterval(scanTimer);
		}

		if (state.aborted) {
			await progressMessage.edit({ content: `⏹️ Analyse interrompue.\n${formatProgress(state)}` });
			return;
		}

		// 3. Rapport
		const report = buildReport(state, guild.id);
		await progressMessage.edit({ content: '✅ Analyse terminée, rapport ci-dessous.' });

		if (dryRun || state.matches.length === 0) {
			await progressMessage.channel.send({
				...report,
				content: `${report.content}\n\n${dryRun ? '🧪 Simulation : rien n\'a été supprimé.' : 'Rien à supprimer.'}`,
			});
			return;
		}

		// 4. Confirmation puis suppression
		await confirmAndDelete(state, progressMessage.channel, report, targetsById);
	} catch (error) {
		logger.error('Purge médias : erreur fatale', error);
		await progressMessage.channel.send(`💥 Erreur : ${error.message}\n${formatProgress(state)}`).catch(() => null);
	} finally {
		current = null;
	}
}

/**
 * Extrait les liens de messages d'un CSV (ou de n'importe quel texte).
 * Ne garde que les liens du serveur donné, sans doublon.
 * @param {string} text
 * @param {string} guildId
 * @returns {{ channelId: string, messageId: string }[]}
 */
function parseMessageLinks(text, guildId) {
	const seen = new Set();
	const links = [];
	const regex = /https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/channels\/(\d+)\/(\d+)\/(\d+)/g;
	for (const [, linkGuildId, channelId, messageId] of text.matchAll(regex)) {
		if (linkGuildId !== guildId || seen.has(messageId)) continue;
		seen.add(messageId);
		links.push({ channelId, messageId });
	}
	return links;
}

/**
 * Supprime les messages listés dans un CSV (celui de la simulation, éventuellement retouché).
 * Pas de nouveau scan : chaque message est relu pour vérifier qu'il t'appartient, puis supprimé.
 * @param {object} options
 * @param {import('discord.js').ChatInputCommandInteraction} options.interaction
 * @param {string} options.text Contenu du fichier
 * @param {import('discord.js').Message} options.progressMessage Message MP de suivi
 */
async function runPurgeFromFile({ interaction, text, progressMessage }) {
	const { guild } = interaction;
	const state = createState(interaction);
	state.verifyAuthor = true;
	current = state;

	try {
		const links = parseMessageLinks(text, guild.id);
		if (links.length === 0) {
			await progressMessage.edit({ content: '❌ Aucun lien de message de ce serveur trouvé dans le fichier.' });
			return;
		}

		const perChannel = new Map();
		for (const link of links) {
			const name = guild.channels.cache.get(link.channelId)?.name ?? link.channelId;
			state.matches.push({ ...link, channelName: name });
			perChannel.set(name, (perChannel.get(name) ?? 0) + 1);
		}

		const top = [...perChannel.entries()].sort((a, b) => b[1] - a[1]);
		const lines = top.slice(0, 15).map(([name, count]) => `• #${name} : ${count}`);
		if (top.length > 15) lines.push(`• … et ${top.length - 15} autre(s) salon(s)`);
		const minutes = Math.ceil((links.length * 2 * DELETE_DELAY_MS) / 60_000);

		await progressMessage.edit({ content: '📄 Fichier lu.' });
		await confirmAndDelete(state, progressMessage.channel, {
			content: [
				`📄 **${links.length} message(s)** à supprimer dans ${perChannel.size} salon(s)`,
				...lines,
				`\nChaque message est vérifié avant suppression (ignoré s'il n'est pas à toi). Durée estimée : jusqu'à ~${minutes} min.`,
			].join('\n').slice(0, 1800),
		});
	} catch (error) {
		logger.error('Purge médias (fichier) : erreur fatale', error);
		await progressMessage.channel.send(`💥 Erreur : ${error.message}\n${formatProgress(state)}`).catch(() => null);
	} finally {
		current = null;
	}
}

/** @returns {boolean} true si une purge était en cours */
function abortPurge() {
	if (!current) return false;
	current.aborted = true;
	return true;
}

function isPurgeRunning() {
	return current !== null;
}

module.exports = { runPurge, runPurgeFromFile, parseMessageLinks, abortPurge, isPurgeRunning, getMediaKinds };
