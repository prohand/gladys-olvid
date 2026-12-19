// -----------------------------------------------------------------------------
// Handlers of the manifest `actions` — the buttons of the Configuration screen.
//
// Each handler resolves a multi-language message `{ en, fr, de, es }`, displayed under
// its button (or throws: the error message is shown instead). They are the
// onboarding path of a "particulier" Olvid profile, which cannot rely on a
// company directory to meet people:
//
//   1. `test_connection`  — is the daemon reachable, which profile do we drive;
//   2. `invitation_link`  — the link the user opens in Olvid to invite Gladys;
//   3. `pending_invitations` — where each invitation stands, and the 4-digit
//      code to type in the Olvid app;
//   4. `validate_sas`     — the code displayed by the Olvid app, typed back
//      into Gladys to complete the mutual trust.
//
// And `profile_photo`, the photo contacts see on the Gladys profile,
// `list_contacts`, who can talk to Gladys and which Gladys user each one is
// linked to, `list_discussions`, the codes a scene uses to post in a
// discussion or a group, and `recent_commands`, the commands sent lately, to
// pick from for the help list.
// -----------------------------------------------------------------------------

import { COMMANDS_OFF, createCommandHistory, parseCommandList } from './commands.js';
import { normalizeConfig } from './config.js';
import { describeOlvidError } from './olvid/daemon.js';
import { shortenContactKey } from './olvid/identifiers.js';
import { downloadProfilePhoto } from './olvid/photo.js';

// Words of the contact list, per language of the Configuration screen.
const CONTACT_WORDS = {
  en: {
    linked: (name) => `linked to ${name}`,
    unlinked: 'not linked',
    gone: (name) => `no longer an Olvid contact, still linked to ${name}: revoke the link`,
  },
  fr: {
    linked: (name) => `lié à ${name}`,
    unlinked: 'non lié',
    gone: (name) => `n'est plus un contact Olvid, toujours lié à ${name} : révoquez le lien`,
  },
  de: {
    linked: (name) => `verknüpft mit ${name}`,
    unlinked: 'nicht verknüpft',
    gone: (name) =>
      `kein Olvid-Kontakt mehr, noch mit ${name} verknüpft: Widerrufe die Verknüpfung`,
  },
  es: {
    linked: (name) => `vinculado a ${name}`,
    unlinked: 'no vinculado',
    gone: (name) => `ya no es un contacto de Olvid, sigue vinculado a ${name}: revoque el vínculo`,
  },
};

// Words of the discussion list, per language of the Configuration screen.
const DISCUSSION_WORDS = {
  en: {
    group: 'group',
    contact: 'contact',
    code: 'code',
    readOnly: 'read-only: Gladys cannot post',
  },
  fr: {
    group: 'groupe',
    contact: 'contact',
    code: 'code',
    readOnly: 'lecture seule : Gladys ne peut pas écrire',
  },
  de: {
    group: 'Gruppe',
    contact: 'Kontakt',
    code: 'Code',
    readOnly: 'schreibgeschützt: Gladys kann nicht schreiben',
  },
  es: {
    group: 'grupo',
    contact: 'contacto',
    code: 'código',
    readOnly: 'solo lectura: Gladys no puede escribir',
  },
};

// Words of the recent commands, per language of the Configuration screen.
const RECENT_COMMAND_WORDS = {
  en: {
    off: 'Commands are turned off (“Prefix of the scene commands” field).',
    none: (prefix) =>
      `No command sent to the scenes since the integration started. Send one from Olvid, such as “${prefix}garage open”, then click again.`,
    head: 'Commands sent to the scenes since the integration started, the latest first:',
    times: (count) => `${count} time(s)`,
    listed: 'already in the help list',
    paste:
      'To show them all with the help, put this in the “Commands shown by “!help”” field (remove the wrong ones first):',
    allListed: 'All of them are already in the help list.',
  },
  fr: {
    off: 'Les commandes sont coupées (champ « Préfixe des commandes de scène »).',
    none: (prefix) =>
      `Aucune commande transmise aux scènes depuis le démarrage de l'intégration. Envoyez-en une depuis Olvid, comme « ${prefix}garage ouvre », puis cliquez à nouveau.`,
    head: "Commandes transmises aux scènes depuis le démarrage de l'intégration, la plus récente d'abord :",
    times: (count) => `${count} fois`,
    listed: "déjà dans la liste de l'aide",
    paste:
      "Pour toutes les afficher avec l'aide, mettez ceci dans le champ « Commandes affichées par « !aide » » (retirez d'abord les mauvaises) :",
    allListed: "Elles sont toutes déjà dans la liste de l'aide.",
  },
  de: {
    off: 'Befehle sind ausgeschaltet (Feld „Präfix der Szenenbefehle“).',
    none: (prefix) =>
      `Seit dem Start der Integration wurde kein Befehl an die Szenen übermittelt. Sende einen aus Olvid, etwa „${prefix}garage auf“, und klicke dann erneut.`,
    head: 'Seit dem Start der Integration an die Szenen übermittelte Befehle, der neueste zuerst:',
    times: (count) => `${count}-mal`,
    listed: 'schon in der Hilfeliste',
    paste:
      'Um alle mit der Hilfe anzuzeigen, trage dies in das Feld „Von „!hilfe“ angezeigte Befehle“ ein (entferne zuerst die falschen):',
    allListed: 'Alle stehen schon in der Hilfeliste.',
  },
  es: {
    off: 'Los comandos están desactivados (campo «Prefijo de los comandos de escena»).',
    none: (prefix) =>
      `Ningún comando enviado a las escenas desde que se inició la integración. Envíe uno desde Olvid, como «${prefix}garaje abrir», y vuelva a hacer clic.`,
    head: 'Comandos enviados a las escenas desde que se inició la integración, el más reciente primero:',
    times: (count) => `${count} vez/veces`,
    listed: 'ya está en la lista de la ayuda',
    paste:
      'Para mostrarlos todos con la ayuda, ponga esto en el campo «Comandos mostrados por «!ayuda»» (quite antes los incorrectos):',
    allListed: 'Todos están ya en la lista de la ayuda.',
  },
};

// "code to type in Olvid", per language of the Configuration screen.
const SAS_TO_TYPE = {
  en: 'code to type in Olvid: ',
  fr: 'code à saisir dans Olvid : ',
  de: 'in Olvid einzugebender Code: ',
  es: 'código que debe introducir en Olvid: ',
};

/**
 * @description Build the action handlers, bound to the daemon session.
 * @param {object} deps - Collaborators.
 * @param {object} deps.daemon - The Olvid daemon session.
 * @param {object} [deps.gladys] - The Gladys SDK instance (`getContacts`).
 * @param {Function} [deps.downloadPhoto] - Fetches a photo URL (seam for the tests).
 * @param {object} [deps.commandHistory] - Commands passed to the scenes (createCommandHistory).
 * @param {Function} [deps.getConfig] - The current configuration (read at each click).
 * @returns {Record<string, Function>} Handlers, keyed by manifest action key.
 * @example
 * const actions = buildActions({ daemon });
 * gladys.onAction('test_connection', actions.test_connection);
 */
export function buildActions({
  daemon,
  gladys,
  downloadPhoto = downloadProfilePhoto,
  commandHistory = createCommandHistory(),
  getConfig = () => normalizeConfig(),
}) {
  return {
    test_connection: async () => {
      const report = await withOlvidErrors(() => daemon.describeStatus());
      return {
        en:
          `Daemon ${report.version} reachable. Profile "${report.profile}" (#${report.identityId}), ` +
          `${report.contacts} Olvid contact(s), ${report.pendingInvitations} invitation(s) in progress.`,
        fr:
          `Démon ${report.version} joignable. Profil « ${report.profile} » (n°${report.identityId}), ` +
          `${report.contacts} contact(s) Olvid, ${report.pendingInvitations} invitation(s) en cours.`,
        de:
          `Daemon ${report.version} erreichbar. Profil „${report.profile}“ (Nr. ${report.identityId}), ` +
          `${report.contacts} Olvid-Kontakt(e), ${report.pendingInvitations} laufende Einladung(en).`,
        es:
          `Daemon ${report.version} accesible. Perfil «${report.profile}» (n.º ${report.identityId}), ` +
          `${report.contacts} contacto(s) de Olvid, ${report.pendingInvitations} invitación(es) en curso.`,
      };
    },

    invitation_link: async () => {
      const link = await withOlvidErrors(() => daemon.getInvitationLink());
      return {
        en:
          `Open this link on the phone running Olvid, then invite Gladys: ${link}\n` +
          'Olvid will then show a 4-digit code: type it in the "Validate an invitation" action below.',
        fr:
          `Ouvrez ce lien sur le téléphone où tourne Olvid, puis invitez Gladys : ${link}\n` +
          "Olvid affichera ensuite un code à 4 chiffres : saisissez-le dans l'action « Valider une invitation » ci-dessous.",
        de:
          `Öffne diesen Link auf dem Telefon, auf dem Olvid läuft, und lade Gladys ein: ${link}\n` +
          'Olvid zeigt dann einen 4-stelligen Code an: Gib ihn unten in der Aktion „Einladung bestätigen“ ein.',
        es:
          `Abra este enlace en el teléfono donde se ejecuta Olvid e invite a Gladys: ${link}\n` +
          'Olvid mostrará entonces un código de 4 cifras: introdúzcalo en la acción «Validar una invitación» de abajo.',
      };
    },

    pending_invitations: async () => {
      const invitations = await withOlvidErrors(() => daemon.listInvitations());
      if (invitations.length === 0) {
        return {
          en: 'No invitation in progress.',
          fr: 'Aucune invitation en cours.',
          de: 'Keine laufende Einladung.',
          es: 'Ninguna invitación en curso.',
        };
      }
      const describe = (invitation, language) => {
        const head = `#${invitation.id} ${invitation.displayName} — ${invitation.status}`;
        if (!invitation.waitsForSas) {
          return head;
        }
        return `${head} — ${SAS_TO_TYPE[language]}${invitation.sas ?? '—'}`;
      };
      return Object.fromEntries(
        Object.keys(SAS_TO_TYPE).map((language) => [
          language,
          invitations.map((invitation) => describe(invitation, language)).join('\n'),
        ]),
      );
    },

    accept_invitations: async () => {
      const accepted = await withOlvidErrors(() => daemon.acceptPendingInvitations());
      if (accepted.length === 0) {
        return {
          en: 'No invitation was waiting for Gladys to accept it.',
          fr: "Aucune invitation n'attendait l'acceptation de Gladys.",
          de: 'Keine Einladung wartete auf die Annahme durch Gladys.',
          es: 'Ninguna invitación esperaba a que Gladys la aceptara.',
        };
      }
      return {
        en: `Accepted: ${accepted.join(', ')}. Exchange the 4-digit code to finish.`,
        fr: `Acceptée(s) : ${accepted.join(', ')}. Échangez le code à 4 chiffres pour terminer.`,
        de: `Angenommen: ${accepted.join(', ')}. Tausche den 4-stelligen Code aus, um abzuschließen.`,
        es: `Aceptada(s): ${accepted.join(', ')}. Intercambie el código de 4 cifras para terminar.`,
      };
    },

    validate_sas: async (fields = {}) => {
      const target = await withOlvidErrors(() =>
        daemon.submitSas({ invitationId: fields.invitation_id, sas: fields.sas }),
      );
      return {
        en: `Code accepted for the invitation #${target.id} (${target.displayName}).`,
        fr: `Code accepté pour l'invitation n°${target.id} (${target.displayName}).`,
        de: `Code für die Einladung Nr. ${target.id} (${target.displayName}) angenommen.`,
        es: `Código aceptado para la invitación n.º ${target.id} (${target.displayName}).`,
      };
    },

    // Olvid side (who is a contact) joined with the Gladys side (who is linked
    // to which user): the one place an administrator sees both. A link whose
    // contact left Olvid is shown too, so it can be revoked.
    list_contacts: async () => {
      const olvidContacts = await withOlvidErrors(() => daemon.listContacts());
      const userByKey = new Map(
        (await gladys.getContacts()).map((link) => [link.contact_id, link.user?.first_name]),
      );
      const lines = olvidContacts
        .map(({ contactKey, name }) => ({
          name,
          state: userByKey.has(contactKey) ? 'linked' : 'unlinked',
          user: userByKey.get(contactKey) ?? '',
        }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const known = new Set(olvidContacts.map((contact) => contact.contactKey));
      for (const [contactKey, user] of userByKey) {
        if (!known.has(contactKey)) {
          lines.push({ name: shortenContactKey(contactKey), state: 'gone', user: user ?? '' });
        }
      }
      if (lines.length === 0) {
        return {
          en: 'No Olvid contact yet: invite Gladys first.',
          fr: "Aucun contact Olvid pour l'instant : invitez d'abord Gladys.",
          de: 'Noch kein Olvid-Kontakt: Lade Gladys zuerst ein.',
          es: 'Todavía no hay ningún contacto de Olvid: invite primero a Gladys.',
        };
      }
      const describe = (line, language) => {
        const words = CONTACT_WORDS[language];
        const state = line.state === 'unlinked' ? words.unlinked : words[line.state](line.user);
        return `${line.name} — ${state}`;
      };
      return Object.fromEntries(
        Object.keys(CONTACT_WORDS).map((language) => [
          language,
          lines.map((line) => describe(line, language)).join('\n'),
        ]),
      );
    },

    // The scene editor cannot list the discussions itself (a dynamic select
    // only knows devices and houses): this is where the codes come from.
    list_discussions: async () => {
      const discussions = await withOlvidErrors(() => daemon.listDiscussions());
      if (discussions.length === 0) {
        return {
          en: 'No Olvid discussion yet: invite Gladys first.',
          fr: "Aucune discussion Olvid pour l'instant : invitez d'abord Gladys.",
          de: 'Noch keine Olvid-Unterhaltung: Lade Gladys zuerst ein.',
          es: 'Todavía no hay ninguna conversación de Olvid: invite primero a Gladys.',
        };
      }
      const describe = (discussion, language) => {
        const words = DISCUSSION_WORDS[language];
        const line = `${discussion.title} (${words[discussion.kind]}) — ${words.code}: ${discussion.code}`;
        return discussion.canSend ? line : `${line} — ${words.readOnly}`;
      };
      return Object.fromEntries(
        Object.keys(DISCUSSION_WORDS).map((language) => [
          language,
          discussions.map((discussion) => describe(discussion, language)).join('\n'),
        ]),
      );
    },

    // The help cannot list the scenes, and a command cannot be told right or
    // mistyped (see createCommandHistory): the commands sent lately are shown,
    // and the administrator keeps the good ones. No Olvid call: it works while
    // the daemon is down.
    recent_commands: async () => {
      const { command_prefix: prefix, command_list: commandList } = getConfig();
      if (prefix === COMMANDS_OFF) {
        return mapLanguages(RECENT_COMMAND_WORDS, (words) => words.off);
      }
      const recent = commandHistory.list();
      if (recent.length === 0) {
        return mapLanguages(RECENT_COMMAND_WORDS, (words) => words.none(prefix));
      }
      // The help list without its prefix, as typed in the field.
      const listed = parseCommandList(commandList, prefix).map((item) => item.slice(prefix.length));
      const isListed = (line) => listed.some((item) => item.toLowerCase() === line.toLowerCase());
      // Commas and semicolons separate the items of the field.
      const added = recent
        .map(({ line }) => line.replace(/[;,]/g, ' ').replace(/\s+/g, ' ').trim())
        .filter((line) => line !== '' && !isListed(line));
      const merged = [...new Set([...listed, ...added])].join(', ');
      return mapLanguages(RECENT_COMMAND_WORDS, (words) => {
        const lines = recent.map(({ line, count }) => {
          const head = `${prefix}${line} — ${words.times(count)}`;
          return isListed(line) ? `${head} — ${words.listed}` : head;
        });
        const tail = added.length > 0 ? `${words.paste}\n${merged}` : words.allListed;
        return `${words.head}\n${lines.join('\n')}\n\n${tail}`;
      });
    },

    // The Configuration screen has no file field: the photo comes from a URL.
    // An empty field removes the photo.
    profile_photo: async (fields = {}) => {
      const url = String(fields.photo_url ?? '').trim();
      if (!url) {
        await withOlvidErrors(() => daemon.removeProfilePhoto());
        return {
          en: 'Photo removed from the Olvid profile of Gladys.',
          fr: 'Photo retirée du profil Olvid de Gladys.',
          de: 'Foto aus dem Olvid-Profil von Gladys entfernt.',
          es: 'Foto eliminada del perfil de Olvid de Gladys.',
        };
      }
      // Checked before the download: no need to fetch a photo nobody can set.
      daemon.assertConnected();
      const photo = await downloadPhoto(url);
      await withOlvidErrors(() => daemon.setProfilePhoto(photo));
      return {
        en: 'Photo updated: your Olvid contacts will see it on the Gladys profile.',
        fr: 'Photo mise à jour : vos contacts Olvid la verront sur le profil de Gladys.',
        de: 'Foto aktualisiert: Deine Olvid-Kontakte sehen es im Profil von Gladys.',
        es: 'Foto actualizada: sus contactos de Olvid la verán en el perfil de Gladys.',
      };
    },
  };
}

// One text per language of the Configuration screen, from its words.
function mapLanguages(wordsByLanguage, describe) {
  return Object.fromEntries(
    Object.entries(wordsByLanguage).map(([language, words]) => [language, describe(words)]),
  );
}

// The UI shows what a handler throws: keep gRPC noise out of it.
async function withOlvidErrors(run) {
  try {
    return await run();
  } catch (e) {
    throw new Error(describeOlvidError(e), { cause: e });
  }
}
