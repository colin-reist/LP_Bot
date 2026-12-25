const { Tournaments, TournamentArtists, TournamentDuels, sequelize } = require('#database');
const { ValidationError } = require('#errorHandler');
const { toTag, toDisplayName } = require('../utils/rule34.js');

/**
 * Règles du tournoi d'artistes.
 *
 * Pas d'arbre fixé d'avance : à chaque tour, les artistes encore en lice sont
 * appariés librement. Le gagnant passe au tour suivant, le perdant est éliminé,
 * et un artiste resté seul en fin de tour est qualifié d'office.
 */

const MAX_ARTISTS = 512;

/**
 * Charge tout l'état d'un tournoi.
 */
async function loadState(tournament, transaction) {
	const where = { fk_tournament: tournament.pk_tournament };
	const artists = await TournamentArtists.findAll({ where, order: [['pk_artist', 'ASC']], transaction });
	const duels = await TournamentDuels.findAll({ where, order: [['pk_duel', 'ASC']], transaction });

	const byId = new Map(artists.map((a) => [a.pk_artist, a]));
	const alive = artists.filter((a) => !a.eliminated);
	const pending = duels.filter((d) => !d.fk_winner);
	const busy = new Set(pending.flatMap((d) => [d.fk_artist1, d.fk_artist2]));
	const round = alive.length ? Math.min(...alive.map((a) => a.round)) : 1;

	return {
		tournament,
		artists,
		duels,
		byId,
		alive,
		pending,
		round,
		decided: duels.length - pending.length,
		// Artistes qui peuvent être mis en duel maintenant
		available: alive.filter((a) => a.round === round && !busy.has(a.pk_artist)),
	};
}

async function getLatestState() {
	const tournament = await Tournaments.findOne({ order: [['pk_tournament', 'DESC']] });
	return tournament ? loadState(tournament) : null;
}

async function getActiveState() {
	const state = await getLatestState();
	if (state?.tournament.status !== 'active') {
		throw new ValidationError('Aucun tournoi en cours. Lance `/tournoi creer` d\'abord.');
	}
	return state;
}

async function createTournament(name, channelId) {
	const latest = await getLatestState();
	if (latest?.tournament.status === 'active') {
		throw new ValidationError(`Le tournoi **${latest.tournament.name}** est encore en cours. Termine-le ou utilise \`/tournoi cloturer\`.`);
	}
	return Tournaments.create({ name, channel_id: channelId });
}

/**
 * Ajoute une liste d'artistes séparés par des virgules, points-virgules ou retours à la ligne.
 * @returns {Promise<{ added: string[], duplicates: string[], invalid: string[], total: number }>}
 */
async function addArtists(text) {
	const state = await getActiveState();
	if (state.round > 1) {
		throw new ValidationError('Le tour 1 est terminé, on ne peut plus ajouter d\'artistes.');
	}

	const known = new Set(state.artists.map((a) => a.tag));
	const added = [];
	const duplicates = [];
	const invalid = [];
	for (const name of text.split(/[,;\n]+/).map((part) => part.trim()).filter(Boolean)) {
		const tag = toTag(name);
		if (!tag) {
			invalid.push(name);
		} else if (known.has(tag)) {
			duplicates.push(tag);
		} else {
			known.add(tag);
			added.push(tag);
		}
	}
	if (known.size > MAX_ARTISTS) throw new ValidationError(`Maximum ${MAX_ARTISTS} artistes par tournoi.`);

	await TournamentArtists.bulkCreate(added.map((tag) => ({ fk_tournament: state.tournament.pk_tournament, tag })));
	return { added, duplicates, invalid, total: known.size };
}

function findArtist(state, name) {
	const tag = toTag(name);
	const artist = state.artists.find((a) => a.tag === tag);
	if (!artist) throw new ValidationError(`**${name}** n'est pas inscrit au tournoi (\`/tournoi ajouter\`).`);
	return artist;
}

/**
 * Choisit les deux artistes du prochain duel. Un nom absent est tiré au sort.
 */
function pickOpponents(state, name1, name2) {
	const chosen = [name1, name2].filter(Boolean).map((name) => {
		const artist = findArtist(state, name);
		if (!state.available.includes(artist)) {
			let reason = `est déjà qualifié pour le tour ${artist.round}, finis d'abord le tour ${state.round}`;
			if (artist.eliminated) reason = 'est éliminé';
			else if (state.pending.some((d) => [d.fk_artist1, d.fk_artist2].includes(artist.pk_artist))) reason = 'a déjà un duel en cours';
			throw new ValidationError(`**${toDisplayName(artist.tag)}** ${reason}.`);
		}
		return artist;
	});
	if (chosen.length === 2 && chosen[0] === chosen[1]) {
		throw new ValidationError('Choisis deux artistes différents.');
	}

	const others = state.available.filter((a) => !chosen.includes(a));
	while (chosen.length < 2) {
		if (others.length === 0) {
			throw new ValidationError(state.pending.length
				? 'Plus aucun duel à lancer pour l\'instant : attends la fin des sondages puis fais `/tournoi resultat`.'
				: 'Il faut au moins deux artistes disponibles (`/tournoi ajouter`).');
		}
		chosen.push(...others.splice(Math.floor(Math.random() * others.length), 1));
	}
	// Si seul artiste2 a été donné, il garde sa place
	return !name1 && name2 ? chosen.reverse() : chosen;
}

/** Vérifie qu'un duel préparé est toujours possible (l'aperçu peut dater de plusieurs minutes). */
async function assertStillAvailable(tournamentId, artists) {
	const state = await getActiveState();
	const ids = new Set(state.available.map((a) => a.pk_artist));
	if (state.tournament.pk_tournament !== tournamentId || !artists.every((a) => ids.has(a.pk_artist))) {
		throw new ValidationError('Un de ces artistes n\'est plus disponible, relance `/tournoi duel`.');
	}
	return state;
}

async function recordDuel(state, artists, channelId, pollMessageId) {
	return TournamentDuels.create({
		fk_tournament: state.tournament.pk_tournament,
		round: state.round,
		fk_artist1: artists[0].pk_artist,
		fk_artist2: artists[1].pk_artist,
		channel_id: channelId,
		poll_message_id: pollMessageId,
	});
}

/**
 * Qualifie d'office un artiste resté seul en fin de tour et détecte la fin du tournoi.
 * @returns {Promise<{ byes: object[], champion: object|null }>}
 */
async function settle(tournament, transaction) {
	const byes = [];
	for (;;) {
		const state = await loadState(tournament, transaction);
		if (state.decided === 0) return { byes, champion: null };

		if (state.alive.length === 1) {
			await tournament.update({ status: 'finished' }, { transaction });
			return { byes, champion: state.alive[0] };
		}

		const inRound = state.alive.filter((a) => a.round === state.round);
		if (inRound.length !== 1) return { byes, champion: null };
		await inRound[0].update({ round: state.round + 1 }, { transaction });
		byes.push(inRound[0]);
	}
}

/**
 * Enregistre le gagnant d'un duel.
 */
async function resolveDuel(state, duel, winnerId, votes) {
	const loserId = winnerId === duel.fk_artist1 ? duel.fk_artist2 : duel.fk_artist1;
	return sequelize.transaction(async (transaction) => {
		// Condition fk_winner null : deux /resultat simultanés ne comptent qu'une fois
		const [count] = await TournamentDuels.update(
			{ fk_winner: winnerId, votes1: votes?.[0] ?? null, votes2: votes?.[1] ?? null },
			{ where: { pk_duel: duel.pk_duel, fk_winner: null }, transaction },
		);
		if (count === 0) throw new ValidationError('Ce duel a déjà été tranché.');
		await TournamentArtists.update({ round: duel.round + 1 }, { where: { pk_artist: winnerId }, transaction });
		await TournamentArtists.update({ eliminated: true }, { where: { pk_artist: loserId }, transaction });
		return settle(state.tournament, transaction);
	});
}

/**
 * Annule le dernier duel d'un artiste (en cours ou déjà tranché) : les deux peuvent rejouer.
 * @returns {Promise<{ duel: object, artists: object[] }>}
 */
async function undoLastDuel(name) {
	const state = await getLatestState();
	if (!state || state.tournament.status === 'closed') throw new ValidationError('Aucun tournoi en cours.');

	const artist = findArtist(state, name);
	const involves = (duel, id) => duel.fk_artist1 === id || duel.fk_artist2 === id;
	const duel = state.duels.findLast((d) => involves(d, artist.pk_artist));
	if (!duel) throw new ValidationError(`**${toDisplayName(artist.tag)}** n'a encore aucun duel.`);
	if (duel.fk_winner && state.duels.some((d) => d.pk_duel > duel.pk_duel && involves(d, duel.fk_winner))) {
		throw new ValidationError('Le gagnant de ce duel a déjà rejoué : annule d\'abord son duel suivant.');
	}

	const artistIds = [duel.fk_artist1, duel.fk_artist2];
	await sequelize.transaction(async (transaction) => {
		await duel.destroy({ transaction });
		await TournamentArtists.update({ round: duel.round, eliminated: false }, { where: { pk_artist: artistIds }, transaction });
		await state.tournament.update({ status: 'active' }, { transaction });
	});
	return { duel, artists: artistIds.map((id) => state.byId.get(id)) };
}

/**
 * Retire un artiste : supprimé s'il n'a jamais joué, éliminé sinon.
 */
async function removeArtist(name) {
	const state = await getActiveState();
	const artist = findArtist(state, name);
	const duels = state.duels.filter((d) => [d.fk_artist1, d.fk_artist2].includes(artist.pk_artist));
	if (artist.eliminated) throw new ValidationError('Cet artiste est déjà éliminé.');
	if (duels.some((d) => !d.fk_winner)) {
		throw new ValidationError('Cet artiste a un duel en cours : utilise `/tournoi annuler` d\'abord.');
	}
	return sequelize.transaction(async (transaction) => {
		if (duels.length === 0) await artist.destroy({ transaction });
		else await artist.update({ eliminated: true }, { transaction });
		return { artist, ...await settle(state.tournament, transaction) };
	});
}

async function closeTournament() {
	const { tournament } = await getActiveState();
	return tournament.update({ status: 'closed' });
}

module.exports = {
	loadState,
	getLatestState,
	getActiveState,
	createTournament,
	addArtists,
	findArtist,
	pickOpponents,
	assertStillAvailable,
	recordDuel,
	resolveDuel,
	undoLastDuel,
	removeArtist,
	closeTournament,
};
