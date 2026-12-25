const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ChannelType, escapeMarkdown } = require('discord.js');
const { ValidationError } = require('../../utils/errorHandler.js');
const { toDisplayName } = require('../../utils/rule34.js');
const tournament = require('../../handlers/tournament.js');
const { buildView } = require('../../handlers/tournamentView.js');
const { runDuel, readPoll, endPoll, isAgeRestricted, assertUsableChannel } = require('../../handlers/tournamentDuel.js');

const label = (artist) => escapeMarkdown(toDisplayName(artist.tag));

/** Annonce les qualifiés d'office et le vainqueur éventuel. */
function outcomeLines({ byes, champion }) {
	return [
		...byes.map((artist) => `🎟️ **${label(artist)}** est qualifié d'office.`),
		champion ? `\n👑 **${label(champion)}** remporte le tournoi !` : null,
	].filter(Boolean);
}

const subcommands = {
	async creer(interaction) {
		const channel = interaction.options.getChannel('salon', true);
		assertUsableChannel(channel);
		const created = await tournament.createTournament(interaction.options.getString('nom', true), channel.id);
		return `🏆 Tournoi **${escapeMarkdown(created.name)}** créé dans ${channel}. Ajoute les artistes avec \`/tournoi ajouter\`.`;
	},

	async ajouter(interaction) {
		const { added, duplicates, invalid, total } = await tournament.addArtists(interaction.options.getString('artistes', true));
		return [
			`✅ **${added.length}** artiste(s) ajouté(s), **${total}** au total.`,
			duplicates.length ? `Déjà inscrits : ${duplicates.map((tag) => escapeMarkdown(toDisplayName(tag))).join(', ')}` : '',
			invalid.length ? `⚠️ Noms invalides : ${invalid.map((name) => escapeMarkdown(name)).join(', ')}` : '',
		].filter(Boolean).join('\n');
	},

	async retirer(interaction) {
		const result = await tournament.removeArtist(interaction.options.getString('artiste', true));
		return [`🗑️ **${label(result.artist)}** retiré du tournoi.`, ...outcomeLines(result)].join('\n');
	},

	async duel(interaction) {
		// L'aperçu contient les images, même s'il est privé
		if (!isAgeRestricted(interaction.channel)) {
			throw new ValidationError('Lance cette commande depuis un salon soumis à une limite d\'âge (l\'aperçu affiche les images).');
		}
		const state = await tournament.getActiveState();
		const channel = await interaction.client.channels.fetch(state.tournament.channel_id).catch(() => null);
		assertUsableChannel(channel);
		const artists = tournament.pickOpponents(
			state,
			interaction.options.getString('artiste1'),
			interaction.options.getString('artiste2'),
		);
		await runDuel(interaction, {
			channel,
			tournamentId: state.tournament.pk_tournament,
			artists,
			duration: interaction.options.getInteger('duree') ?? 24,
		});
		return null;
	},

	async resultat(interaction) {
		const state = await tournament.getActiveState();
		if (state.pending.length === 0) throw new ValidationError('Aucun duel en cours.');

		const forced = interaction.options.getString('gagnant');
		if (forced) {
			const winner = tournament.findArtist(state, forced);
			const duel = state.pending.find((d) => [d.fk_artist1, d.fk_artist2].includes(winner.pk_artist));
			if (!duel) throw new ValidationError(`**${label(winner)}** n'a pas de duel en cours.`);
			const poll = await endPoll(interaction.client, duel);
			const outcome = await tournament.resolveDuel(state, duel, winner.pk_artist, poll?.votes);
			return [`✅ **${label(winner)}** déclaré gagnant.`, ...outcomeLines(outcome)].join('\n');
		}

		const lines = [];
		for (const duel of state.pending) {
			const [a, b] = [state.byId.get(duel.fk_artist1), state.byId.get(duel.fk_artist2)];
			const title = `${label(a)} vs ${label(b)}`;
			const poll = await readPoll(interaction.client, duel);
			if (!poll) {
				lines.push(`⚠️ ${title} : sondage introuvable, tranche avec l'option \`gagnant\`.`);
			} else if (!poll.ended) {
				lines.push(`⏳ ${title} : ${poll.votes.join(' – ')}, fin <t:${Math.floor(poll.message.poll.expiresTimestamp / 1000)}:R>`);
			} else if (poll.votes[0] === poll.votes[1]) {
				lines.push(`⚖️ ${title} : égalité (${poll.votes.join(' – ')}), tranche avec l'option \`gagnant\`.`);
			} else {
				const winner = poll.votes[0] > poll.votes[1] ? a : b;
				const outcome = await tournament.resolveDuel(state, duel, winner.pk_artist, poll.votes);
				lines.push(`✅ ${title} : **${label(winner)}** gagne (${poll.votes.join(' – ')})`, ...outcomeLines(outcome));
			}
		}
		return lines.join('\n');
	},

	async annuler(interaction) {
		const { duel, artists } = await tournament.undoLastDuel(interaction.options.getString('artiste', true));
		if (!duel.fk_winner) await endPoll(interaction.client, duel);
		return `↩️ Duel **${artists.map(label).join(' vs ')}** annulé, ils peuvent rejouer. Les messages publiés restent dans <#${duel.channel_id}>, supprime-les si besoin.`;
	},

	async tableau(interaction) {
		const state = await tournament.getLatestState();
		if (!state) throw new ValidationError('Aucun tournoi pour l\'instant. Lance `/tournoi creer`.');
		return buildView(state, interaction.guildId);
	},

	async cloturer() {
		const closed = await tournament.closeTournament();
		return `🔒 Tournoi **${escapeMarkdown(closed.name)}** clôturé.`;
	},
};

/** Artistes proposés selon l'option en cours de saisie. */
function autocompleteChoices(state, option, sub) {
	if (option === 'gagnant') {
		const ids = new Set(state.pending.flatMap((d) => [d.fk_artist1, d.fk_artist2]));
		return state.artists.filter((a) => ids.has(a.pk_artist));
	}
	if (sub === 'duel') return state.available;
	if (sub === 'annuler') {
		const ids = new Set(state.duels.flatMap((d) => [d.fk_artist1, d.fk_artist2]));
		return state.artists.filter((a) => ids.has(a.pk_artist));
	}
	return state.alive;
}

const artistOption = (name, description, required = false) => (o) => o
	.setName(name).setDescription(description).setRequired(required).setAutocomplete(true);

module.exports = {
	category: 'fun',
	cooldown: 3,
	data: new SlashCommandBuilder()
		.setName('tournoi')
		.setDescription('Tournoi d\'artistes')
		.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
		.addSubcommand((sub) => sub.setName('creer').setDescription('Crée un tournoi')
			.addStringOption((o) => o.setName('nom').setDescription('Nom du tournoi').setMaxLength(100).setRequired(true))
			.addChannelOption((o) => o.setName('salon').setDescription('Salon où publier les duels (limite d\'âge activée)')
				.addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setRequired(true)))
		.addSubcommand((sub) => sub.setName('ajouter').setDescription('Ajoute des artistes')
			.addStringOption((o) => o.setName('artistes').setDescription('Noms séparés par des virgules').setRequired(true)))
		.addSubcommand((sub) => sub.setName('retirer').setDescription('Retire un artiste')
			.addStringOption(artistOption('artiste', 'Artiste à retirer', true)))
		.addSubcommand((sub) => sub.setName('duel').setDescription('Prépare un duel : 9 images par artiste et un sondage')
			.addStringOption(artistOption('artiste1', 'Premier artiste (vide = tiré au sort)'))
			.addStringOption(artistOption('artiste2', 'Deuxième artiste (vide = tiré au sort)'))
			.addIntegerOption((o) => o.setName('duree').setDescription('Durée du sondage en heures (24 par défaut)').setMinValue(1).setMaxValue(768)))
		.addSubcommand((sub) => sub.setName('resultat').setDescription('Enregistre les sondages terminés')
			.addStringOption(artistOption('gagnant', 'Tranche un duel à la main')))
		.addSubcommand((sub) => sub.setName('annuler').setDescription('Annule le dernier duel d\'un artiste')
			.addStringOption(artistOption('artiste', 'Un des deux artistes du duel', true)))
		.addSubcommand((sub) => sub.setName('tableau').setDescription('Affiche l\'avancement du tournoi'))
		.addSubcommand((sub) => sub.setName('cloturer').setDescription('Arrête le tournoi en cours')),

	async autocomplete(interaction) {
		const state = await tournament.getLatestState();
		if (!state) return interaction.respond([]);
		const focused = interaction.options.getFocused(true);
		const search = focused.value.toLowerCase().replaceAll(' ', '_');
		const choices = autocompleteChoices(state, focused.name, interaction.options.getSubcommand())
			.filter((artist) => artist.tag.includes(search))
			.slice(0, 25)
			.map((artist) => ({ name: toDisplayName(artist.tag), value: artist.tag }));
		await interaction.respond(choices);
	},

	async execute(interaction) {
		await interaction.deferReply({ flags: MessageFlags.Ephemeral });
		try {
			const result = await subcommands[interaction.options.getSubcommand()](interaction);
			if (typeof result === 'string') {
				await interaction.editReply(result.length > 2000 ? `${result.slice(0, 1990)}\n…` : result);
			} else if (result) {
				await interaction.editReply(result);
			}
		} catch (error) {
			if (!(error instanceof ValidationError)) throw error;
			await interaction.editReply(`❌ ${error.message}`.slice(0, 2000));
		}
	},
};
