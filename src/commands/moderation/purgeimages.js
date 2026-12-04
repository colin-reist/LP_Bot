const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags, ChannelType } = require('discord.js');
const ids = require('#config/ids');
const { runPurge, abortPurge, isPurgeRunning } = require('../../handlers/purgeImages.js');

const CHANNEL_TYPES = [
	ChannelType.GuildText,
	ChannelType.GuildAnnouncement,
	ChannelType.GuildVoice,
	ChannelType.GuildForum,
	ChannelType.GuildMedia,
	ChannelType.PublicThread,
	ChannelType.PrivateThread,
	ChannelType.AnnouncementThread,
];

const addFilters = (sub) => sub
	.addChannelOption((o) => o.setName('salon').setDescription('Limiter à un salon (ses threads inclus)').addChannelTypes(...CHANNEL_TYPES))
	.addStringOption((o) => o.setName('depuis').setDescription('Date de début incluse, AAAA-MM-JJ'))
	.addStringOption((o) => o.setName('jusqua').setDescription('Date de fin incluse, AAAA-MM-JJ'))
	.addChannelOption((o) => o.setName('exclure').setDescription('Catégorie à ignorer (salons et threads)').addChannelTypes(ChannelType.GuildCategory))
	.addChannelOption((o) => o.setName('exclure2').setDescription('Autre catégorie à ignorer').addChannelTypes(ChannelType.GuildCategory))
	.addChannelOption((o) => o.setName('exclure3').setDescription('Autre catégorie à ignorer').addChannelTypes(ChannelType.GuildCategory));

/**
 * "AAAA-MM-JJ" → timestamp UTC (ms). endOfDay : renvoie le début du jour suivant.
 * @returns {number|null|undefined} null si vide, undefined si invalide
 */
function parseDay(value, endOfDay = false) {
	if (!value) return null;
	if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
	const ts = Date.parse(`${value}T00:00:00Z`);
	if (Number.isNaN(ts)) return undefined;
	return endOfDay ? ts + 24 * 3600 * 1000 : ts;
}

module.exports = {
	category: 'moderation',
	cooldown: 10,
	data: new SlashCommandBuilder()
		.setName('purgeimages')
		.setDescription('Supprime tes anciens messages contenant des médias')
		.setDefaultMemberPermissions(PermissionFlagsBits.Administrator)
		.addSubcommand((sub) => addFilters(sub.setName('simulation').setDescription('Liste ce qui serait supprimé, sans rien supprimer')))
		.addSubcommand((sub) => addFilters(sub.setName('supprimer').setDescription('Analyse puis supprime après confirmation')))
		.addSubcommand((sub) => sub.setName('stop').setDescription('Interrompt la purge en cours')),

	async execute(interaction) {
		const reply = (content) => interaction.reply({ content, flags: MessageFlags.Ephemeral });

		// Réservée au propriétaire : la commande ne supprime que SES messages
		if (interaction.user.id !== ids.users.dev) {
			return reply('❌ Commande réservée au propriétaire du bot.');
		}

		const sub = interaction.options.getSubcommand();

		if (sub === 'stop') {
			return reply(abortPurge() ? '⏹️ Arrêt demandé, la purge s\'arrête après l\'opération en cours.' : 'Aucune purge en cours.');
		}

		if (isPurgeRunning()) {
			return reply('⚠️ Une purge est déjà en cours. Utilise `/purgeimages stop` pour l\'arrêter.');
		}

		const since = parseDay(interaction.options.getString('depuis'));
		const until = parseDay(interaction.options.getString('jusqua'), true);
		if (since === undefined || until === undefined) {
			return reply('❌ Format de date invalide, utilise AAAA-MM-JJ (ex. 2022-06-30).');
		}
		if (since && until && since >= until) {
			return reply('❌ La date de début doit précéder la date de fin.');
		}

		// L'option peut renvoyer un salon partiel (thread non en cache) : on récupère l'objet complet
		const channelOption = interaction.options.getChannel('salon');
		let channel = null;
		if (channelOption) {
			channel = await interaction.guild.channels.fetch(channelOption.id).catch(() => null);
			if (!channel) return reply('❌ Salon inaccessible pour le bot.');
		}

		const excludedCategories = new Set(
			['exclure', 'exclure2', 'exclure3']
				.map((name) => interaction.options.getChannel(name)?.id)
				.filter(Boolean),
		);

		let progressMessage;
		try {
			const dm = await interaction.user.createDM();
			progressMessage = await dm.send('⏳ Préparation de la purge…');
		} catch {
			return reply('❌ Impossible de t\'envoyer un MP (le suivi se fait en MP). Ouvre tes MP pour ce serveur et relance.');
		}

		await reply(`🚀 ${sub === 'simulation' ? 'Simulation' : 'Analyse'} lancée. Suivi et rapport en MP.`);

		// Volontairement non attendu : le scan peut durer bien plus que les 15 min d'une interaction
		runPurge({
			interaction,
			dryRun: sub === 'simulation',
			channel,
			excludedCategories,
			since,
			until,
			progressMessage,
		});
	},
};
