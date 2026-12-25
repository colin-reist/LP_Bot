const { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, escapeMarkdown } = require('discord.js');
const { Tournaments } = require('#database');
const { loadState } = require('./tournament.js');
const { toDisplayName } = require('../utils/rule34.js');

const LINES_PER_PAGE = 15;
const BAR_LENGTH = 16;

const label = (artist) => escapeMarkdown(toDisplayName(artist.tag));

function roundName(state, round) {
	const count = state.artists.filter((a) => a.round >= round).length;
	if (count <= 2) return 'Finale';
	if (count <= 4) return 'Demi-finales';
	if (count <= 8) return 'Quarts de finale';
	return `Tour ${round}`;
}

function duelLine(state, duel, guildId) {
	const [a, b] = [state.byId.get(duel.fk_artist1), state.byId.get(duel.fk_artist2)];
	const link = `[sondage](https://discord.com/channels/${guildId}/${duel.channel_id}/${duel.poll_message_id})`;
	if (!duel.fk_winner) return `⏳ ${label(a)} **vs** ${label(b)} · ${link}`;

	const mark = (artist) => (artist.pk_artist === duel.fk_winner ? `**${label(artist)}**` : `~~${label(artist)}~~`);
	const score = duel.votes1 === null ? 'vs' : `${duel.votes1} – ${duel.votes2}`;
	return `✅ ${mark(a)} ${score} ${mark(b)}`;
}

/** Découpe tous les tours en pages de lignes. */
function buildPages(state, guildId) {
	const pages = [];
	const lastPlayed = Math.max(1, ...state.duels.map((d) => d.round));
	// Tournoi fini : le vainqueur est déjà "au tour suivant", qui n'existe pas
	const lastRound = state.tournament.status === 'finished' ? lastPlayed : Math.max(state.round, lastPlayed);
	for (let round = 1; round <= lastRound; round++) {
		const duels = state.duels.filter((d) => d.round === round);
		const played = new Set(duels.flatMap((d) => [d.fk_artist1, d.fk_artist2]));
		const lines = [
			...duels.map((d) => duelLine(state, d, guildId)),
			// Passé au tour suivant sans duel
			...state.artists
				.filter((a) => a.round > round && !played.has(a.pk_artist))
				.map((a) => `🎟️ **${label(a)}** qualifié d'office`),
		];
		if (lines.length === 0) lines.push('*Aucun duel pour l\'instant.*');
		for (let i = 0; i < lines.length; i += LINES_PER_PAGE) {
			pages.push({ round, lines: lines.slice(i, i + LINES_PER_PAGE) });
		}
	}
	return pages;
}

function waitingList(artists) {
	let text = '';
	for (const [i, artist] of artists.entries()) {
		const next = `${text ? ', ' : ''}${label(artist)}`;
		if (text.length + next.length > 980) return `${text} … et ${artists.length - i} autre(s)`;
		text += next;
	}
	return text;
}

/**
 * Tableau du tournoi (embed + boutons de navigation).
 * @param {object} state État renvoyé par loadState
 * @param {string} guildId
 * @param {number} [requestedPage] Par défaut : première page du tour en cours
 */
function buildView(state, guildId, requestedPage) {
	const { tournament, alive, decided, available, pending, round } = state;
	const pages = buildPages(state, guildId);
	const currentRound = Math.min(round, pages.at(-1).round);
	const current = pages.findIndex((p) => p.round === currentRound);
	const index = Math.min(Math.max(requestedPage ?? current, 0), pages.length - 1);
	const page = pages[index];

	const total = decided + Math.max(alive.length - 1, 0);
	const ratio = total ? decided / total : 0;
	const filled = Math.round(ratio * BAR_LENGTH);
	const champion = tournament.status === 'finished' ? alive[0] : null;

	const embed = new EmbedBuilder()
		.setColor('#EBBC4E')
		.setTitle(`🏆 ${tournament.name}`)
		.setDescription([
			champion ? `### 👑 Vainqueur : ${label(champion)}` : null,
			`${'▰'.repeat(filled)}${'▱'.repeat(BAR_LENGTH - filled)} **${Math.round(ratio * 100)} %**`,
			`Duels tranchés : **${decided}/${total}** · En cours : **${pending.length}** · En lice : **${alive.length}/${state.artists.length}**`,
			tournament.status === 'closed' ? '*Tournoi clôturé.*' : null,
			`### ${roundName(state, page.round)}`,
			...page.lines,
		].filter((line) => line !== null).join('\n').slice(0, 4096))
		.setFooter({ text: `Page ${index + 1}/${pages.length}` });

	if (tournament.status === 'active' && page.round === round && available.length > 0) {
		embed.addFields({ name: `À passer ce tour (${available.length})`, value: waitingList(available) });
	}

	const components = pages.length > 1
		? [new ActionRowBuilder().addComponents(
			new ButtonBuilder()
				.setCustomId(`tournoi_vue_${tournament.pk_tournament}_${index - 1}`)
				.setLabel('◀ Précédent')
				.setStyle(ButtonStyle.Secondary)
				.setDisabled(index === 0),
			new ButtonBuilder()
				.setCustomId(`tournoi_vue_${tournament.pk_tournament}_${index + 1}`)
				.setLabel('Suivant ▶')
				.setStyle(ButtonStyle.Secondary)
				.setDisabled(index === pages.length - 1),
		)]
		: [];

	return { embeds: [embed], components };
}

/** @param {import('discord.js').ButtonInteraction} interaction */
async function handleViewButton(interaction) {
	await interaction.deferUpdate();
	const [tournamentId, page] = interaction.customId.replace('tournoi_vue_', '').split('_').map(Number);
	const tournament = await Tournaments.findByPk(tournamentId);
	if (!tournament) return;
	await interaction.editReply(buildView(await loadState(tournament), interaction.guildId, page));
}

module.exports = { buildView, handleViewButton };
