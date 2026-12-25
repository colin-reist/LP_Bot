const {
	ActionRowBuilder,
	AttachmentBuilder,
	ButtonBuilder,
	ButtonStyle,
	ComponentType,
	MessageFlags,
	PermissionFlagsBits,
	escapeMarkdown,
} = require('discord.js');
const logger = require('../logger.js');
const { ValidationError } = require('../utils/errorHandler.js');
const { ImagePicker, searchPosts, suggestTags, toDisplayName } = require('../utils/rule34.js');
const { assertStillAvailable, recordDuel } = require('./tournament.js');

const IMAGES_PER_ARTIST = 9;
// Le token d'une interaction expire après 15 min : on garde de la marge
const PREVIEW_TIMEOUT_MS = 10 * 60_000;
const POLL_ANSWER_MAX = 55;

const REQUIRED_PERMISSIONS = [
	PermissionFlagsBits.ViewChannel,
	PermissionFlagsBits.SendMessages,
	PermissionFlagsBits.AttachFiles,
	PermissionFlagsBits.SendPolls,
	PermissionFlagsBits.ReadMessageHistory,
];

function isAgeRestricted(channel) {
	return Boolean(channel?.isThread() ? channel.parent?.nsfw : channel?.nsfw);
}

/** Vérifie que le salon peut recevoir des duels (limite d'âge et permissions du bot). */
function assertUsableChannel(channel) {
	if (!channel?.isTextBased()) throw new ValidationError('Salon du tournoi introuvable.');
	if (!isAgeRestricted(channel)) {
		throw new ValidationError(`${channel} n'est pas soumis à une limite d'âge : active-la dans les réglages du salon.`);
	}
	const missing = channel.permissionsFor(channel.guild.members.me)?.missing(REQUIRED_PERMISSIONS) ?? ['ViewChannel'];
	if (missing.length > 0) {
		throw new ValidationError(`Il me manque des permissions dans ${channel} : ${missing.map((p) => `\`${p}\``).join(', ')}.`);
	}
}

/** Recherche un artiste et prépare ses premières images. */
async function prepareSide(artist) {
	const name = toDisplayName(artist.tag);
	const picker = new ImagePicker(await searchPosts(artist.tag));
	const images = await picker.next(IMAGES_PER_ARTIST);
	if (images.length === 0) {
		const suggestions = (await suggestTags(artist.tag)).filter((tag) => tag !== artist.tag);
		throw new ValidationError([
			`Aucune image utilisable pour **${escapeMarkdown(name)}** (tag \`${artist.tag}\`).`,
			suggestions.length ? `Tags proches : ${suggestions.map((tag) => `\`${tag}\``).join(', ')}.` : '',
			'Corrige le nom avec `/tournoi retirer` puis `/tournoi ajouter`.',
		].filter(Boolean).join('\n'));
	}
	return { artist, name, picker, images };
}

function buildMessage(side) {
	return {
		content: `# 🎨 ${escapeMarkdown(side.name)}`,
		files: side.images.map(({ buffer, extension }, i) => new AttachmentBuilder(buffer, { name: `image-${i + 1}.${extension}` })),
		allowedMentions: { parse: [] },
	};
}

function buildPreview(side) {
	const message = buildMessage(side);
	if (side.images.length < IMAGES_PER_ARTIST) {
		message.content += `\n⚠️ Seulement ${side.images.length} image(s) trouvée(s).`;
	}
	// attachments: [] retire les images précédentes lors d'une modification
	return { ...message, attachments: [] };
}

function buildControls(sides) {
	const button = (id, text, style) => new ButtonBuilder().setCustomId(id).setLabel(text.slice(0, 80)).setStyle(style);
	return [new ActionRowBuilder().addComponents(
		button('duel_publier', '✅ Publier', ButtonStyle.Success),
		button('duel_autres_0', `🔄 ${sides[0].name}`, ButtonStyle.Secondary),
		button('duel_autres_1', `🔄 ${sides[1].name}`, ButtonStyle.Secondary),
		button('duel_annuler', 'Annuler', ButtonStyle.Danger),
	)];
}

/**
 * Publie les deux messages et le sondage, puis enregistre le duel.
 * En cas d'échec en cours de route, les messages déjà envoyés sont supprimés.
 */
async function publish(channel, tournamentId, sides, duration) {
	const artists = sides.map((side) => side.artist);
	const state = await assertStillAvailable(tournamentId, artists);
	const sent = [];
	try {
		for (const side of sides) sent.push(await channel.send(buildMessage(side)));
		const poll = await channel.send({
			poll: {
				question: { text: 'Lequel des deux préfères-tu ?' },
				answers: sides.map((side) => ({ text: side.name.slice(0, POLL_ANSWER_MAX) })),
				duration,
				allowMultiselect: false,
			},
		});
		sent.push(poll);
		await recordDuel(state, artists, channel.id, poll.id);
		return poll;
	} catch (error) {
		await Promise.allSettled(sent.map((message) => message.delete()));
		throw error;
	}
}

/**
 * Aperçu privé des images, puis publication sur validation.
 * @param {import('discord.js').ChatInputCommandInteraction} interaction Déjà différée en éphémère
 */
async function runDuel(interaction, { channel, tournamentId, artists, duration }) {
	const sides = await Promise.all(artists.map(prepareSide));

	const previews = [
		await interaction.editReply(buildPreview(sides[0])),
		await interaction.followUp({ ...buildPreview(sides[1]), attachments: undefined, flags: MessageFlags.Ephemeral }),
	];
	const controls = await interaction.followUp({
		content: `Aperçu visible par toi seul. Publier dans ${channel} avec un sondage de ${duration} h ? (🔄 = autres images)`,
		components: buildControls(sides),
		flags: MessageFlags.Ephemeral,
	});
	const updateControls = (content) => interaction.editReply({ message: controls.id, content, components: [] })
		.catch((error) => logger.warn(`Duel : aperçu non mis à jour : ${error.message}`));

	const collector = controls.createMessageComponentCollector({ componentType: ComponentType.Button, time: PREVIEW_TIMEOUT_MS });
	let busy = false;

	collector.on('collect', async (click) => {
		try {
			await click.deferUpdate();
			if (busy) return;
			busy = true;

			if (click.customId === 'duel_annuler') {
				collector.stop('done');
				await updateControls('❌ Duel annulé, rien n\'a été publié.');
			} else if (click.customId === 'duel_publier') {
				collector.stop('done');
				await updateControls('📤 Publication en cours…');
				const poll = await publish(channel, tournamentId, sides, duration);
				await updateControls(`✅ Duel publié : ${poll.url}\nÀ la fin du sondage : \`/tournoi resultat\`.`);
			} else {
				const index = Number(click.customId.at(-1));
				const images = await sides[index].picker.next(IMAGES_PER_ARTIST);
				if (images.length > 0) {
					sides[index].images = images;
					await interaction.editReply({ message: previews[index].id, ...buildPreview(sides[index]) });
				}
			}
		} catch (error) {
			if (!(error instanceof ValidationError)) logger.error('Duel : erreur', error);
			if (collector.ended) await updateControls(`❌ Rien n'a été publié : ${error.message}`);
		} finally {
			busy = false;
		}
	});

	collector.on('end', (_, reason) => {
		if (reason !== 'done') updateControls('⌛ Aperçu expiré, relance `/tournoi duel`.');
	});
}

/**
 * Lit le sondage d'un duel.
 * @returns {Promise<{ message: import('discord.js').Message, votes: number[], ended: boolean }|null>} null si introuvable
 */
async function readPoll(client, duel) {
	try {
		const channel = await client.channels.fetch(duel.channel_id);
		const message = await channel.messages.fetch({ message: duel.poll_message_id, force: true, cache: false });
		if (!message.poll) return null;
		return {
			message,
			votes: [...message.poll.answers.values()].map((answer) => answer.voteCount),
			// Le décompte n'est exact qu'une fois finalisé par Discord
			ended: message.poll.resultsFinalized,
		};
	} catch (error) {
		logger.warn(`Duel ${duel.pk_duel} : sondage illisible : ${error.message}`);
		return null;
	}
}

/** Ferme un sondage encore ouvert. */
async function endPoll(client, duel) {
	const result = await readPoll(client, duel);
	if (result && !result.ended) {
		await result.message.poll.end().catch((error) => logger.warn(`Sondage non fermé : ${error.message}`));
	}
	return result;
}

module.exports = { runDuel, readPoll, endPoll, isAgeRestricted, assertUsableChannel };
