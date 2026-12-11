/**
 * Seven RH — Couche de données
 * Persistance localStorage + modèle de données + listes de référence.
 * Toute liste "métier" (services, postes, conventions...) vit dans DB.settings
 * pour rester paramétrable depuis un futur module Paramètres, plutôt que
 * codée en dur dans les vues.
 */

const ROOT_KEY = 'sevenrh_companies';
const CURRENT_COMPANY_KEY = 'sevenrh_current_company_id';
/** §retour QA du 26/08/2026 (point 2.6) : file d'attente de re-tentative pour les écritures
 * Supabase en arrière-plan qui échouent — voir DB._pendingSync/_pushInBackground plus bas. Clé
 * SÉPARÉE de ROOT_KEY (jamais imbriquée dans l'objet entreprise) : ROOT_KEY est déjà volumineux
 * (documents/logos en base64, historique d'audit qui ne fait que grossir) et flirte déjà avec le
 * quota localStorage (voir le gestionnaire QuotaExceededError de saveCompanies) — cette file ne
 * garde que des identifiants et de petits objets (jamais une liste de salariés/demandes entière),
 * pour ne jamais aggraver ce risque. */
const PENDING_SYNC_KEY = 'sevenrh_pending_sync';
/** Comptes de connexion gardés en parallèle (bascule multi-entreprise façon Gmail, demande du
 * 21/08/2026) — chaque entrée garde son propre jeton Supabase (access + refresh token), PAS de
 * rapport avec les "comptes de connexion" créés pour un salarié au sein d'UNE entreprise
 * (openCreerCompteConnexionModal) : ici il s'agit de plusieurs comptes Supabase Auth DIFFÉRENTS
 * (donc potentiellement dans des entreprises différentes) gardés utilisables sans ressaisir de mot
 * de passe. Voir DB.getSavedAccounts()/switchToSavedAccount()/logoutCurrentAccount() plus bas. */
const SAVED_ACCOUNTS_KEY = 'sevenrh_saved_accounts';
const NOTIF_STORAGE_LIMIT = 500; // même logique que le Journal d'audit (borné à 2000) : évite une croissance illimitée du blob localStorage au fil des années
/** §correctif retour QA du 27/08/2026 ("ce vestige mériterait d'être retiré", audit du 23/08/2026,
 * section 1) : contrairement à ROOT_KEY/CURRENT_COMPANY_KEY, jamais effacée par
 * _purgeLocalCompanyCache() — permet à DB.init() de distinguer un TOUT PREMIER lancement (avant
 * toute inscription/connexion réelle sur ce navigateur, où semer une entreprise de démonstration a
 * du sens) d'un cache simplement vidé après une déconnexion ou corrompu sur un appareil qui a déjà
 * servi à un vrai compte (où ressemer une fausse entreprise de démo n'a jamais de sens — voir DB.init). */
const HAS_RUN_BEFORE_KEY = 'sevenrh_has_run_before';

/**
 * Administrateur BERTOLIS (§9.6) — l'éditeur du logiciel, PAS un salarié d'une entreprise cliente.
 * Stocké hors de ROOT_KEY (aucune entreprise ne le "possède") avec sa propre clé de session, pour
 * qu'un accès BERTOLIS ne puisse jamais se confondre avec une session salarié d'entreprise.
 */
const BERTOLIS_ADMINS_KEY = 'sevenrh_bertolis_admins';
const BERTOLIS_SESSION_KEY = 'sevenrh_bertolis_session';

/**
 * Clé d'accès à l'Edge Function "bertolis-tickets" (tickets support et erreurs de TOUTES les entreprises). Elle n'est plus écrite
 * dans le code (revue du 13/10/2026 : ce fichier est public, le secret l'était donc aussi, ainsi que dans l'historique du
 * dépôt) : la console BERTOLIS la demande à la connexion et ne la garde que pour la session du navigateur (sessionStorage,
 * effacée à la déconnexion ou à la fermeture de l'onglet). Elle doit correspondre au secret Supabase "BERTOLIS_TICKETS_SECRET".
 */
const BERTOLIS_ACCESS_KEY_STORAGE = 'sevenrh_bertolis_key';

function getBertolisAccessKey() {
  try { return sessionStorage.getItem(BERTOLIS_ACCESS_KEY_STORAGE) || ''; }
  catch (err) { return ''; }
}

function setBertolisAccessKey(cle) {
  try {
    const propre = String(cle || '').trim();
    if (propre) sessionStorage.setItem(BERTOLIS_ACCESS_KEY_STORAGE, propre);
    else sessionStorage.removeItem(BERTOLIS_ACCESS_KEY_STORAGE);
  } catch (err) { /* stockage indisponible : la clé devra être ressaisie */ }
}

/**
 * Rôles disponibles et niveau d'accès associé. IMPORTANT — ceci est une simulation
 * de rôles côté navigateur, pas un vrai contrôle d'accès serveur : toute personne
 * ouvrant les outils de développement peut lire/modifier localStorage directement.
 * Utile pour valider les écrans et le workflow, pas pour un déploiement multi-utilisateurs réel.
 */
// §correctif audit du 23/08/2026 (§5) : "directeur" renommé "proprietaire" — ce rôle cumulait
// toutes les permissions, la gestion de l'abonnement et une dérogation de self-service sans
// rapport avec un titre de "directeur" (beaucoup d'entreprises ont plusieurs directeurs — comm,
// commercial... — qui n'ont aucune raison de porter ce rôle). Unique par entreprise (contrainte
// SQL, voir migration 0033), transférable (voir DB.transferProprietaire / transfer_proprietaire).
const ROLES = {
  SALARIE: 'salarie',
  MANAGER: 'manager',
  RH: 'rh',
  COMPTABILITE: 'comptabilite',
  PROPRIETAIRE: 'proprietaire'
};

const ROLE_LABELS = {
  salarie: 'Salarié',
  manager: 'Manager',
  rh: 'RH',
  comptabilite: 'Comptabilité',
  proprietaire: 'Propriétaire'
};

/**
 * Catalogue des permissions individuelles (§8 du cahier des charges). Chaque droit peut être
 * activé/désactivé indépendamment du rôle via `employee.permissionsOverrides`. IMPORTANT — comme
 * pour les rôles (voir plus haut), ceci reste une simulation côté navigateur : la vérification
 * réelle devra être refaite côté serveur dans la version commerciale (§8, dernière ligne).
 */
const PERMISSIONS = {
  VOIR_PROPRE_FICHE: 'voirPropreFiche',
  MODIFIER_PROPRES_COORDONNEES: 'modifierPropresCoordonnees',
  VOIR_SALARIES: 'voirSalaries',
  VOIR_EQUIPE: 'voirEquipe',
  CREER_SALARIE: 'creerSalarie',
  MODIFIER_SALARIE: 'modifierSalarie',
  ARCHIVER_SALARIE: 'archiverSalarie',
  SUPPRIMER_SALARIE: 'supprimerSalarie',
  VOIR_INFOS_CONTRACTUELLES: 'voirInfosContractuelles',
  VOIR_INFOS_FINANCIERES: 'voirInfosFinancieres',
  VOIR_COMPTEURS: 'voirCompteurs',
  MODIFIER_COMPTEURS: 'modifierCompteurs',
  CREER_DEMANDE_ABSENCE: 'creerDemandeAbsence',
  VALIDER_ABSENCE: 'validerAbsence',
  REFUSER_ABSENCE: 'refuserAbsence',
  ANNULER_ABSENCE: 'annulerAbsence',
  SAISIR_MALADIE: 'saisirMaladie',
  PROLONGER_MALADIE: 'prolongerMaladie',
  VOIR_CALENDRIER_GENERAL: 'voirCalendrierGeneral',
  VOIR_CALENDRIER_EQUIPE: 'voirCalendrierEquipe',
  CREER_NOTE_FRAIS: 'creerNoteFrais',
  VALIDER_NOTE_FRAIS: 'validerNoteFrais',
  CONTROLER_NOTE_FRAIS: 'controlerNoteFrais',
  MARQUER_NOTE_REMBOURSEE: 'marquerNoteRemboursee',
  CALCULER_TICKETS_RESTAURANT: 'calculerTicketsRestaurant',
  CORRIGER_TICKETS_RESTAURANT: 'corrigerTicketsRestaurant',
  EXPORTER_PAIE: 'exporterPaie',
  GERER_PARAMETRES: 'gererParametres',
  GERER_UTILISATEURS: 'gererUtilisateurs',
  GERER_PERMISSIONS: 'gererPermissions',
  VOIR_JOURNAL_AUDIT: 'voirJournalAudit',
  GERER_ABONNEMENTS: 'gererAbonnements',
  GERER_TICKETS: 'gererTickets',
  GERER_ENTRETIENS: 'gererEntretiens',
  GERER_IDEES: 'gererIdees',
  // Audit du 26/11/2026 : passer la commande de titres-restaurant (envoi ou dépôt du fichier) est réservé à qui a ce droit (RH, propriétaire), avec double validation ; la comptabilité ne l'a plus.
  ENVOYER_COMMANDE_TICKETS: 'envoyerCommandeTickets',
  // Audit du 26/11/2026 : droit de consulter les totaux de paie agrégés (masse, cotisations globales) sans accès au journal de paie nominatif. Prévu pour la comptabilité ; les écrans de totaux le consulteront.
  VOIR_PAIE_AGREGEE: 'voirPaieAgregee'
};

/** Permissions accordées par défaut à chaque rôle — reproduit le comportement actuel de l'app
 * (avant l'introduction des permissions individuelles), pour que le passage à ce système ne change
 * rien tant qu'aucune surcharge individuelle n'est définie sur un salarié. */
const DEFAULT_ROLE_PERMISSIONS = {
  salarie: [
    PERMISSIONS.VOIR_PROPRE_FICHE, PERMISSIONS.MODIFIER_PROPRES_COORDONNEES, PERMISSIONS.VOIR_COMPTEURS,
    PERMISSIONS.CREER_DEMANDE_ABSENCE, PERMISSIONS.CREER_NOTE_FRAIS, PERMISSIONS.VOIR_CALENDRIER_GENERAL
  ],
  // VALIDER_ABSENCE / REFUSER_ABSENCE / VALIDER_NOTE_FRAIS ne sont PAS accordés au manager par défaut :
  // dans canActOnRequestFor/canManageRequestFor, ces clés déclenchent un accès complet (bypass), sans
  // restriction d'équipe. Un manager valide via le mécanisme normal (son rôle == l'étape du workflow en
  // cours + appartenance à l'équipe du salarié) ; lui accorder ces permissions par défaut romprait la
  // règle "un manager n'agit que sur son équipe" pour l'ensemble de l'entreprise.
  manager: [
    PERMISSIONS.VOIR_PROPRE_FICHE, PERMISSIONS.MODIFIER_PROPRES_COORDONNEES, PERMISSIONS.VOIR_COMPTEURS,
    PERMISSIONS.CREER_DEMANDE_ABSENCE, PERMISSIONS.CREER_NOTE_FRAIS, PERMISSIONS.VOIR_CALENDRIER_GENERAL,
    PERMISSIONS.VOIR_EQUIPE, PERMISSIONS.VOIR_CALENDRIER_EQUIPE,
    // Contrairement à VALIDER_NOTE_FRAIS (bypass company-wide), CONTROLER_NOTE_FRAIS ne fait que
    // confirmer le rôle manager à l'étape non-finale du workflow frais (cf. canActOnRequestFor) —
    // sans lui, un manager ne pourrait plus agir sur les notes de frais de sa propre équipe.
    PERMISSIONS.CONTROLER_NOTE_FRAIS
  ],
  rh: [
    PERMISSIONS.VOIR_PROPRE_FICHE, PERMISSIONS.MODIFIER_PROPRES_COORDONNEES, PERMISSIONS.VOIR_COMPTEURS,
    PERMISSIONS.CREER_DEMANDE_ABSENCE, PERMISSIONS.CREER_NOTE_FRAIS, PERMISSIONS.VOIR_CALENDRIER_GENERAL,
    PERMISSIONS.VOIR_SALARIES, PERMISSIONS.VOIR_CALENDRIER_EQUIPE, PERMISSIONS.CREER_SALARIE,
    PERMISSIONS.MODIFIER_SALARIE, PERMISSIONS.ARCHIVER_SALARIE, PERMISSIONS.VOIR_INFOS_CONTRACTUELLES,
    PERMISSIONS.MODIFIER_COMPTEURS, PERMISSIONS.VALIDER_ABSENCE,
    PERMISSIONS.REFUSER_ABSENCE, PERMISSIONS.ANNULER_ABSENCE, PERMISSIONS.SAISIR_MALADIE,
    PERMISSIONS.PROLONGER_MALADIE, PERMISSIONS.VALIDER_NOTE_FRAIS, PERMISSIONS.CALCULER_TICKETS_RESTAURANT,
    PERMISSIONS.CORRIGER_TICKETS_RESTAURANT, PERMISSIONS.EXPORTER_PAIE, PERMISSIONS.GERER_PARAMETRES,
    PERMISSIONS.GERER_UTILISATEURS, PERMISSIONS.VOIR_JOURNAL_AUDIT, PERMISSIONS.GERER_TICKETS,
    PERMISSIONS.GERER_ENTRETIENS, PERMISSIONS.GERER_IDEES, PERMISSIONS.ENVOYER_COMMANDE_TICKETS, PERMISSIONS.VOIR_PAIE_AGREGEE
  ],
  comptabilite: [
    PERMISSIONS.VOIR_PROPRE_FICHE, PERMISSIONS.MODIFIER_PROPRES_COORDONNEES, PERMISSIONS.VOIR_COMPTEURS,
    PERMISSIONS.CREER_DEMANDE_ABSENCE, PERMISSIONS.CREER_NOTE_FRAIS, PERMISSIONS.VOIR_CALENDRIER_GENERAL,
    PERMISSIONS.CONTROLER_NOTE_FRAIS, PERMISSIONS.MARQUER_NOTE_REMBOURSEE,
    // Sans CORRIGER_TICKETS_RESTAURANT : la Comptabilité consulte/exporte les tickets restaurant mais
    // ne corrige pas manuellement le calcul (réservé à RH/Propriétaire, cf. les compteurs de congés).
    PERMISSIONS.CALCULER_TICKETS_RESTAURANT, PERMISSIONS.VOIR_PAIE_AGREGEE
  ],
  proprietaire: Object.values(PERMISSIONS)
};

/** Vérifie une permission individuelle : une surcharge explicite sur le salarié (true ou false)
 * prime toujours sur le défaut de son rôle. */
function hasPermission(employee, permissionKey) {
  if (!employee) return false;
  const overrides = employee.permissionsOverrides || {};
  if (Object.prototype.hasOwnProperty.call(overrides, permissionKey)) return Boolean(overrides[permissionKey]);
  return (DEFAULT_ROLE_PERMISSIONS[employee.role] || []).includes(permissionKey);
}

/** Taux de TVA français en vigueur (loi fiscale, non paramétrable par l'entreprise). */
const TVA_RATES = [20, 10, 5.5, 2.1, 0];

/**
 * Offres commerciales BERTOLIS (§36) — point de départ configurable, pas une grille tarifaire figée :
 * BERTOLIS ajuste les plafonds selon ses propres offres commerciales. Seul le plafond de salariés est
 * suivi pour l'instant (affiché à titre indicatif) ; le blocage réel de fonctionnalités par offre et
 * la console de gestion BERTOLIS (activer/suspendre une entreprise, facturation) restent à construire.
 */
const OFFRES_BERTOLIS = {
  essai: { label: 'Essai gratuit', nombreSalariesMax: null },
  essentiel: { label: 'Essentiel', nombreSalariesMax: 10 },
  professionnel: { label: 'Professionnel', nombreSalariesMax: 25 },
  premium: { label: 'Premium', nombreSalariesMax: null },
  // À la carte (14/08/2026) : pas de plafond de salariés (voir hasModule()/upsertSubscriptionFromStripe
  // Subscription dans billing/index.ts) — présent ici surtout pour que tout code qui affiche
  // OFFRES_BERTOLIS[abo.offre] (console BERTOLIS, etc.) montre un libellé correct plutôt que de
  // retomber sur "Essai gratuit" par défaut.
  a_la_carte: { label: 'À la carte', nombreSalariesMax: null }
};

const ABONNEMENT_STATUT_LABELS = {
  actif: 'Actif',
  impaye: 'Impayé',
  suspendu: 'Suspendu',
  resilie: 'Résilié',
  non_souscrit: 'Non souscrit'
};

function makeEmptyAbonnement() {
  return {
    offre: 'essai', // clé de OFFRES_BERTOLIS, ou 'a_la_carte' (voir LANDING_ALACARTE_MODULES, app.js)
    periodicite: 'mensuel', // 'mensuel' | 'annuel'
    statut: 'actif', // voir ABONNEMENT_STATUT_LABELS
    dateDebut: toISODate(new Date()),
    dateRenouvellement: '',
    nombreSalariesMax: OFFRES_BERTOLIS.essai.nombreSalariesMax,
    modules: [] // [{ key, quantite }], seulement rempli quand offre === 'a_la_carte'
  };
}

/**
 * Modèles d'export paie (§34). IMPORTANT — ce sont des POINTS DE DÉPART configurables, pas des
 * formats certifiés : Sage/Silae/Cegid/ADP/PayFit ont des specs d'import propriétaires qui varient
 * selon la version et le paramétrage de chaque client, et l'app n'a pas accès à ces specs exactes.
 * Chaque modèle ne fixe que des conventions courantes et peu risquées (délimiteur), jamais un
 * mappage de colonnes prétendument garanti — voir le message affiché sur l'écran Export paie.
 * "personnalise" est le seul mode où les colonnes elles-mêmes sont configurables (voir
 * settings.exportPaieColonnes).
 */
const EXPORT_PAIE_MODELES = {
  generique: { label: 'Générique (CSV standard)', delimiter: ';' },
  sage: { label: 'Sage', delimiter: ';' },
  silae: { label: 'Silae', delimiter: ';' },
  cegid: { label: 'Cegid', delimiter: ';' },
  adp: { label: 'ADP', delimiter: ',' },
  payfit: { label: 'PayFit', delimiter: ';' },
  personnalise: { label: 'Personnalisé', delimiter: ';' }
};

// Garde en mémoire (pas persistée) les entreprises pour qui la migration des catégories de salarié
// a déjà été tentée cette session — évite de retenter l'écriture à chaque DB.getSettings() une fois
// que settings.categoriesSalarie existe déjà (le check normal suffit alors), et pendant le bref
// instant avant la fin du premier appel this.saveCurrentCompany() lui-même synchrone.
const _categoriesSalarieMigratedCompanyIds = new Set();

// Même principe que ci-dessus, pour le correctif conventions collectives (voir DB.getSettings()) —
// évite de retenter l'écriture à chaque lecture une fois la liste déjà complétée cette session.
const _conventionsCollectivesMigratedCompanyIds = new Set();

// §retour Betty du 16/09/2026 ("le statut « cadre » n'apparaît pas dans la liste déroulante",
// malgré le correctif du 27/08/2026 déjà en place) — même principe que les deux Sets ci-dessus,
// pour le rattrapage du socle standard de catégories de salarié (voir DB.getSettings()).
const _categoriesSalarieBaseMigratedCompanyIds = new Set();

/** Catalogue des conventions collectives françaises avec leur code IDCC (Identifiant De Convention
 * Collective), sourcé du wiki travail-industrie.com (lui-même dérivé des brochures JORF/Légifrance)
 * — la liste officielle complète du Ministère du Travail dépasse 700 entrées, dont une grande partie
 * très régionales/obsolètes ; ce catalogue couvre les ~180 conventions les plus courantes pour une
 * PME/ETI française, classées par secteur. Non exhaustif par construction — si une entreprise ne
 * trouve pas la sienne, "Aucune" reste toujours disponible plutôt que d'obliger un choix erroné.
 *
 * §retour QA du 26/08/2026 (point 6.1) : "liste statique, jamais liée à la source" — recherché un
 * vrai jeu de données ouvert (même principe que seedSchoolHolidays, point 6.5) pour resynchroniser
 * automatiquement ; AUCUN n'existe en accès libre pour les conventions collectives (contrairement au
 * calendrier scolaire) — la base KALI officielle n'est accessible que via l'API Légifrance (PISTE),
 * qui exige un compte + des identifiants OAuth à enregistrer, hors de portée d'une simple correction
 * de données. Solution retenue à la place : pointer explicitement vers l'outil officiel de
 * vérification (voir le lien "Vérifier ma convention" dans Paramètres → Entreprise,
 * renderParametresEntreprise) plutôt que de laisser cette liste statique sans aucun moyen de la
 * confronter à la source réelle. Les codes IDCC changent occasionnellement (fusions de branches
 * professionnelles) — cette liste peut donc être en retard sur un IDCC précis, d'où l'importance du
 * lien de vérification plutôt qu'une confiance aveugle dans ce catalogue. */
const IDCC_CONVENTIONS = [
  // Industrie
  { code: '18', nom: 'Industries textiles', secteur: 'Industrie' },
  { code: '44', nom: 'Industries chimiques', secteur: 'Industrie' },
  { code: '45', nom: 'Caoutchouc', secteur: 'Industrie' },
  { code: '83', nom: 'Menuiseries et charpentes (ancienne convention)', secteur: 'Industrie' },
  { code: '87', nom: 'Carrières et matériaux', secteur: 'Industrie' },
  { code: '158', nom: 'Bois et scieries', secteur: 'Industrie' },
  { code: '176', nom: 'Industrie pharmaceutique', secteur: 'Industrie' },
  { code: '184', nom: 'Imprimerie de labeur', secteur: 'Industrie' },
  { code: '200', nom: 'Exploitations frigorifiques', secteur: 'Industrie' },
  { code: '207', nom: 'Cuirs et peaux', secteur: 'Industrie' },
  { code: '247', nom: 'Industries de l\'habillement', secteur: 'Industrie' },
  { code: '292', nom: 'Plasturgie', secteur: 'Industrie' },
  { code: '489', nom: 'Industries du cartonnage', secteur: 'Industrie' },
  { code: '567', nom: 'Bijouterie-joaillerie-orfèvrerie', secteur: 'Industrie' },
  { code: '637', nom: 'Industries et commerce de la récupération (recyclage)', secteur: 'Industrie' },
  { code: '650', nom: 'Métallurgie ingénieurs et cadres (ancienne)', secteur: 'Industrie' },
  { code: '669', nom: 'Fabrication mécanique du verre', secteur: 'Industrie' },
  { code: '700', nom: 'Papiers-cartons (cadres)', secteur: 'Industrie' },
  { code: '1090', nom: 'Services de l\'automobile', secteur: 'Industrie' },
  { code: '1170', nom: 'Tuiles et briques', secteur: 'Industrie' },
  { code: '1388', nom: 'Industrie du pétrole', secteur: 'Industrie' },
  { code: '1396', nom: 'Produits alimentaires élaborés (conserves, plats préparés)', secteur: 'Industrie' },
  { code: '1411', nom: 'Industrie de l\'ameublement', secteur: 'Industrie' },
  { code: '1492', nom: 'Production papiers-cartons (OETAM)', secteur: 'Industrie' },
  { code: '1534', nom: 'Industrie de la viande', secteur: 'Industrie' },
  { code: '1555', nom: 'Produits pharmaceutiques et vétérinaires (fabrication-commerce)', secteur: 'Industrie' },
  { code: '1558', nom: 'Industries céramiques de France', secteur: 'Industrie' },
  { code: '1580', nom: 'Industrie de la chaussure', secteur: 'Industrie' },
  { code: '1586', nom: 'Industries charcutières', secteur: 'Industrie' },
  { code: '1747', nom: 'Boulangerie-pâtisserie industrielle', secteur: 'Industrie' },
  { code: '1938', nom: 'Transformation des volailles', secteur: 'Industrie' },
  { code: '2003', nom: 'Métallurgie Vosges (ancienne convention territoriale)', secteur: 'Industrie' },
  { code: '2147', nom: 'Eau et assainissement', secteur: 'Industrie' },
  { code: '2528', nom: 'Maroquinerie', secteur: 'Industrie' },
  { code: '2728', nom: 'Sucreries et raffineries de sucre', secteur: 'Industrie' },
  { code: '3109', nom: 'Industries alimentaires diverses', secteur: 'Industrie' },
  { code: '3222', nom: 'Menuiseries et charpentes', secteur: 'Industrie' },
  { code: '3238', nom: 'Papiers et cartons (production et transformation)', secteur: 'Industrie' },
  { code: '3248', nom: 'Métallurgie', secteur: 'Industrie' },
  { code: '3249', nom: 'Industrie du béton', secteur: 'Industrie' },
  { code: '3255', nom: 'Boulangerie-pâtisserie industrielle et œuf', secteur: 'Industrie' },
  // BTP
  { code: '1412', nom: 'Génie climatique (installation aéraulique, thermique, frigorifique)', secteur: 'BTP' },
  { code: '1596', nom: 'Bâtiment ≤ 10 salariés (ouvriers)', secteur: 'BTP' },
  { code: '1597', nom: 'Bâtiment > 10 salariés (ouvriers)', secteur: 'BTP' },
  { code: '1702', nom: 'Travaux publics (ouvriers)', secteur: 'BTP' },
  { code: '2420', nom: 'Cadres du bâtiment', secteur: 'BTP' },
  { code: '2609', nom: 'ETAM du bâtiment', secteur: 'BTP' },
  { code: '2614', nom: 'ETAM des travaux publics', secteur: 'BTP' },
  { code: '3107', nom: 'ETAM BTP Martinique', secteur: 'BTP' },
  { code: '3212', nom: 'Cadres des travaux publics', secteur: 'BTP' },
  { code: '3216', nom: 'Négoce des matériaux de construction', secteur: 'BTP' },
  // Services
  { code: '86', nom: 'Publicité', secteur: 'Services' },
  // §retour Betty du 16/09/2026 : signalée manquante ("IDCC 0982" puis "IDCC 0892" — le bon numéro,
  // vérifié sur Légifrance/LégiSocial/Doctrine, était 892).
  { code: '716', nom: 'Distribution de films (employés et ouvriers)', secteur: 'Services' }, // ajouté le 26/11/2026 (audit) : aucune règle de congés propre codée pour 716 ni 892
  { code: '892', nom: 'Distribution de films (cadres et agents de maîtrise)', secteur: 'Services' },
  { code: '218', nom: 'Organismes de sécurité sociale', secteur: 'Services' },
  { code: '240', nom: 'Greffes des tribunaux de commerce', secteur: 'Services' },
  { code: '454', nom: 'Remontées mécaniques & ski', secteur: 'Services' },
  { code: '478', nom: 'Sociétés financières', secteur: 'Services' },
  { code: '759', nom: 'Pompes funèbres', secteur: 'Services' },
  { code: '787', nom: 'Experts-comptables', secteur: 'Services' },
  { code: '1043', nom: 'Gardiens & concierges d\'immeubles', secteur: 'Services' },
  { code: '1266', nom: 'Restauration de collectivités', secteur: 'Services' },
  { code: '1285', nom: 'Entreprises artistiques et culturelles', secteur: 'Services' },
  { code: '1307', nom: 'Salles de cinéma', secteur: 'Services' },
  { code: '1316', nom: 'Tourisme social et familial', secteur: 'Services' },
  { code: '1351', nom: 'Prévention et sécurité', secteur: 'Services' },
  { code: '1413', nom: 'Permanents du travail temporaire', secteur: 'Services' },
  { code: '1468', nom: 'Crédit Mutuel', secteur: 'Services' },
  { code: '1480', nom: 'Journalistes', secteur: 'Services' },
  { code: '1486', nom: 'Bureaux d\'études techniques (Syntec)', secteur: 'Services' },
  { code: '1501', nom: 'Restauration rapide', secteur: 'Services' },
  { code: '1512', nom: 'Promotion immobilière', secteur: 'Services' },
  { code: '1516', nom: 'Organismes de formation', secteur: 'Services' },
  { code: '1518', nom: 'Animation - ÉCLAT', secteur: 'Services' },
  { code: '1527', nom: 'Immobilier', secteur: 'Services' },
  { code: '1631', nom: 'Hôtellerie de plein air', secteur: 'Services' },
  { code: '1672', nom: 'Sociétés d\'assurances', secteur: 'Services' },
  { code: '1710', nom: 'Agences de voyages', secteur: 'Services' },
  { code: '1794', nom: 'Institutions de prévoyance', secteur: 'Services' },
  { code: '1909', nom: 'Organismes de tourisme', secteur: 'Services' },
  { code: '1922', nom: 'Radiodiffusion', secteur: 'Services' },
  { code: '1951', nom: 'Experts en automobile', secteur: 'Services' },
  { code: '1979', nom: 'Hôtels, cafés, restaurants (HCR)', secteur: 'Services' },
  { code: '2002', nom: 'Blanchisserie, pressing et teinturerie', secteur: 'Services' },
  { code: '2098', nom: 'Prestataires de services tertiaire', secteur: 'Services' },
  { code: '2120', nom: 'Banques', secteur: 'Services' },
  { code: '2121', nom: 'Édition (livre)', secteur: 'Services' },
  { code: '2128', nom: 'Mutualité', secteur: 'Services' },
  { code: '2148', nom: 'Télécommunications', secteur: 'Services' },
  { code: '2149', nom: 'Activités du déchet', secteur: 'Services' },
  { code: '2150', nom: 'SA et fondations d\'HLM (ESH)', secteur: 'Services' },
  { code: '2152', nom: 'Personnel enseignant des CFA et CFC (UNETP/FNOGEC)', secteur: 'Services' },
  { code: '2190', nom: 'Missions locales et PAIO', secteur: 'Services' },
  { code: '2205', nom: 'Notariat', secteur: 'Services' },
  { code: '2247', nom: 'Courtage d\'assurances', secteur: 'Services' },
  { code: '2257', nom: 'Casinos', secteur: 'Services' },
  { code: '2272', nom: 'Assainissement et maintenance industrielle', secteur: 'Services' },
  { code: '2332', nom: 'Entreprises d\'architecture', secteur: 'Services' },
  { code: '2335', nom: 'Agences générales d\'assurances', secteur: 'Services' },
  { code: '2372', nom: 'Distribution directe', secteur: 'Services' },
  { code: '2378', nom: 'Travail temporaire (intérim)', secteur: 'Services' },
  { code: '2397', nom: 'Mannequins (agences de mannequins)', secteur: 'Services' },
  { code: '2511', nom: 'Sport', secteur: 'Services' },
  { code: '2543', nom: 'Géomètres-experts', secteur: 'Services' },
  { code: '2596', nom: 'Coiffure', secteur: 'Services' },
  { code: '2642', nom: 'Production audiovisuelle', secteur: 'Services' },
  { code: '2683', nom: 'Portage de presse', secteur: 'Services' },
  { code: '2691', nom: 'Enseignement privé indépendant (hors contrat)', secteur: 'Services' },
  { code: '2717', nom: 'Entreprises techniques au service de la création et de l\'événement', secteur: 'Services' },
  { code: '2785', nom: 'Ventes volontaires aux enchères / commissaires-priseurs', secteur: 'Services' },
  { code: '3016', nom: 'Ateliers et chantiers d\'insertion', secteur: 'Services' },
  { code: '3032', nom: 'Esthétique-cosmétique et parfumerie', secteur: 'Services' },
  { code: '3043', nom: 'Propreté et services associés', secteur: 'Services' },
  { code: '3090', nom: 'Spectacle vivant privé', secteur: 'Services' },
  { code: '3097', nom: 'Production cinématographique', secteur: 'Services' },
  { code: '3127', nom: 'Services à la personne (entreprises)', secteur: 'Services' },
  { code: '3218', nom: 'Enseignement privé non lucratif (EPNL)', secteur: 'Services' },
  { code: '3219', nom: 'Portage salarial', secteur: 'Services' },
  { code: '3220', nom: 'Habitat social (OPH et Coop\'HLM)', secteur: 'Services' },
  { code: '3239', nom: 'Particulier employeur', secteur: 'Services' },
  { code: '3250', nom: 'Commissaires de justice et sociétés de ventes volontaires', secteur: 'Services' },
  { code: '3253', nom: 'Salariés des cabinets d\'avocats', secteur: 'Services' },
  { code: '7501', nom: 'Caisses régionales du Crédit agricole', secteur: 'Services' },
  // Commerce
  { code: '43', nom: 'Import-export et commerce international', secteur: 'Commerce' },
  { code: '179', nom: 'Coopératives de consommation', secteur: 'Commerce' },
  { code: '493', nom: 'Vins et spiritueux, gros', secteur: 'Commerce' },
  { code: '573', nom: 'Commerces de gros (étendue)', secteur: 'Commerce' },
  { code: '675', nom: 'Succursales habillement', secteur: 'Commerce' },
  { code: '731', nom: 'Quincaillerie (cadres)', secteur: 'Commerce' },
  { code: '843', nom: 'Boulangerie-pâtisserie artisanale', secteur: 'Commerce' },
  { code: '992', nom: 'Boucherie & charcuterie', secteur: 'Commerce' },
  { code: '1267', nom: 'Pâtisserie artisanale', secteur: 'Commerce' },
  { code: '1383', nom: 'Quincaillerie (employés et agents de maîtrise)', secteur: 'Commerce' },
  { code: '1431', nom: 'Optique-lunetterie de détail', secteur: 'Commerce' },
  { code: '1483', nom: 'Commerce de l\'habillement', secteur: 'Commerce' },
  { code: '1487', nom: 'Horlogerie-bijouterie détail', secteur: 'Commerce' },
  { code: '1504', nom: 'Poissonnerie', secteur: 'Commerce' },
  { code: '1505', nom: 'Commerce alimentaire de proximité', secteur: 'Commerce' },
  { code: '1517', nom: 'Commerces de détail non alimentaires (CDNA)', secteur: 'Commerce' },
  { code: '1536', nom: 'Distributeurs conseils hors domicile (CHD)', secteur: 'Commerce' },
  { code: '1539', nom: 'Entreprises du bureau et du numérique', secteur: 'Commerce' },
  { code: '1557', nom: 'Commerce des articles de sport', secteur: 'Commerce' },
  { code: '1606', nom: 'Bricolage', secteur: 'Commerce' },
  { code: '1686', nom: 'Audiovisuel, électronique et équipement ménager', secteur: 'Commerce' },
  { code: '1760', nom: 'Jardineries et graineteries', secteur: 'Commerce' },
  { code: '1880', nom: 'Négoce de l\'ameublement', secteur: 'Commerce' },
  { code: '1947', nom: 'Négoce de bois d\'œuvre', secteur: 'Commerce' },
  { code: '1978', nom: 'Fleuristes & animaleries', secteur: 'Commerce' },
  { code: '2156', nom: 'Grands magasins et magasins populaires', secteur: 'Commerce' },
  { code: '2198', nom: 'Commerce à distance (VAD / e-commerce)', secteur: 'Commerce' },
  { code: '2216', nom: 'Commerce alimentaire (grande distribution)', secteur: 'Commerce' },
  { code: '3224', nom: 'Distribution et commerce de gros des papiers-cartons', secteur: 'Commerce' },
  { code: '3237', nom: 'Commerce de détail alimentaire spécialisé', secteur: 'Commerce' },
  { code: '3254', nom: 'Boucherie-poissonnerie', secteur: 'Commerce' },
  // Santé
  { code: '29', nom: 'FEHAP (CCN 51)', secteur: 'Santé' },
  { code: '413', nom: 'Établissements pour personnes handicapées (CCN 66)', secteur: 'Santé' },
  { code: '959', nom: 'Laboratoires de biologie médicale', secteur: 'Santé' },
  { code: '993', nom: 'Prothésistes dentaires', secteur: 'Santé' },
  { code: '1147', nom: 'Cabinets médicaux', secteur: 'Santé' },
  { code: '1261', nom: 'ALISFA (centres sociaux, accueil de jeunes enfants)', secteur: 'Santé' },
  { code: '1619', nom: 'Cabinets dentaires', secteur: 'Santé' },
  { code: '1621', nom: 'Répartition pharmaceutique', secteur: 'Santé' },
  { code: '1982', nom: 'Négoce médico-technique', secteur: 'Santé' },
  { code: '1996', nom: 'Pharmacie d\'officine', secteur: 'Santé' },
  { code: '2104', nom: 'Thermalisme', secteur: 'Santé' },
  { code: '2264', nom: 'Hospitalisation privée', secteur: 'Santé' },
  { code: '2564', nom: 'Vétérinaires praticiens salariés', secteur: 'Santé' },
  { code: '2941', nom: 'Aide à domicile (BAD)', secteur: 'Santé' },
  // Transports
  { code: '16', nom: 'Transport routier', secteur: 'Transports' },
  { code: '275', nom: 'Transport aérien (personnel au sol)', secteur: 'Transports' },
  { code: '538', nom: 'Manutention ferroviaire', secteur: 'Transports' },
  { code: '1424', nom: 'Transports publics urbains', secteur: 'Transports' },
  { code: '1612', nom: 'Travail aérien, navigants des essais et réceptions', secteur: 'Transports' },
  { code: '2480', nom: 'Manutention portuaire, Fort-de-France', secteur: 'Transports' },
  { code: '2583', nom: 'Sociétés d\'autoroutes', secteur: 'Transports' },
  { code: '3017', nom: 'Ports et manutention', secteur: 'Transports' },
  { code: '3217', nom: 'Branche ferroviaire', secteur: 'Transports' },
  // Agriculture
  { code: '112', nom: 'Industrie laitière', secteur: 'Agriculture' },
  { code: '1077', nom: 'Négoce agricole et engrais (produits du sol)', secteur: 'Agriculture' },
  { code: '1404', nom: 'Commerce et réparation de matériels agricoles', secteur: 'Agriculture' },
  { code: '1589', nom: 'Mareyeurs-expéditeurs', secteur: 'Agriculture' },
  { code: '1930', nom: 'Transformation des grains (meunerie)', secteur: 'Agriculture' },
  { code: '7018', nom: 'Entreprises du paysage', secteur: 'Agriculture' },
  { code: '7024', nom: 'Production agricole et CUMA', secteur: 'Agriculture' }
];

/** Format d'affichage standard "Nom (IDCC XXXX)" — utilisé pour peupler
 * DEFAULT_SETTINGS.conventionsCollectives ; gardé en fonction nommée au cas où un futur écran
 * aurait besoin de reconstruire ce même libellé (ex. recherche/filtre par secteur). */
function formatConventionCollective(c) {
  return `${c.nom} (IDCC ${c.code})`;
}

/** §retour Betty du 29/09/2026 ("la TVA devrait être calculée toute seule") : le numéro de TVA
 * intracommunautaire français se déduit ENTIÈREMENT du SIREN (les 9 premiers chiffres du SIRET) par
 * une formule officielle fixe, aucun appel réseau nécessaire (contrairement à la raison sociale/
 * l'adresse/la convention collective, qui dépendent d'un répertoire externe) :
 * clé = (12 + 3 × (SIREN mod 97)) mod 97, puis FR + clé (2 chiffres) + SIREN. Retourne null pour un
 * SIRET dont les 14 chiffres ne sont pas encore tous saisis, jamais une valeur partielle/fausse. */
function calculerTvaDepuisSiret(siret) {
  const digits = String(siret || '').replace(/\s/g, '');
  if (!/^\d{14}$/.test(digits)) return null;
  const siren = digits.slice(0, 9);
  const cle = (12 + 3 * (Number(siren) % 97)) % 97;
  return `FR${String(cle).padStart(2, '0')}${siren}`;
}

// Listes de référence par défaut (modifiables via DB.settings une fois le
// module Paramètres construit — elles ne sont donc pas figées dans le code).
const DEFAULT_SETTINGS = {
  // Les services/équipes ont leur propre catalogue structuré (company.services), pas une simple
  // liste de textes : voir makeEmptyService()/seedServices() et l'onglet Paramètres dédié.
  // §retour Betty du 18/09/2026 (point 5) : chaque poste porte désormais 3 formes (masculin/
  // féminin/neutre au point médian) au lieu d'un simple intitulé unique au point médian —
  // employee.poste continue de stocker la forme neutre (`neutre` ci-dessous, jamais changée), les 2
  // autres ne servent qu'à l'affichage (voir getPosteAccorde). ensurePostesGenresBackfilled migre
  // une entreprise déjà créée avant ce changement (simple tableau de chaînes).
  postes: [
    { neutre: 'Directeur·rice général·e', masculin: 'Directeur général', feminin: 'Directrice générale' },
    { neutre: 'Responsable RH', masculin: 'Responsable RH', feminin: 'Responsable RH' },
    { neutre: 'Chargé·e RH', masculin: 'Chargé RH', feminin: 'Chargée RH' },
    { neutre: 'Comptable', masculin: 'Comptable', feminin: 'Comptable' },
    { neutre: 'Commercial·e', masculin: 'Commercial', feminin: 'Commerciale' },
    { neutre: 'Développeur·se', masculin: 'Développeur', feminin: 'Développeuse' },
    { neutre: 'Technicien·ne support', masculin: 'Technicien support', feminin: 'Technicienne support' }
  ],
  conventionsCollectives: ['Aucune', ...IDCC_CONVENTIONS.map(formatConventionCollective)],
  statutsPro: ['Non cadre', 'Cadre', 'Agent de maîtrise', 'Dirigeant'],
  typesContrat: ['CDI', 'CDD', 'Stage', 'Alternance', 'Apprentissage', 'Intérim'],
  forfaits: ['Aucun', 'Forfait jours', 'Forfait heures'],
  joursOuvres: ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'],
  schoolZone: 'C', // 'A' | 'B' | 'C', code court, aligné avec LeaveType.zones / seedSchoolHolidays()
  // Couleurs de l'entreprise (retour du 16/11/2026) : vide = couleurs de Nexus. Les palettes sont celles des quatre espaces du menu.
  couleurs: { principale: '', menuTexte: '', miseEnAvant: '', fond: '', palettes: { personnel: 'marine-moyen', equipe: 'dore', administration: 'marine', parametres: 'marine-moyen' } },
  // §correctif retour QA du 27/08/2026 : format des NOUVEAUX matricules (AAAA-NNNN par défaut, ex.
  // 2026-0001) — false retire le tiret (20260001). Purement cosmétique : voir formatMatricule ;
  // n'affecte jamais l'unicité, garantie côté serveur indépendamment de ce réglage.
  matriculeAvecTiret: true,
  // Brief du 12/10/2026 (A1) : pause déduite par défaut d'un NOUVEAU créneau de planning (minutes) — reste
  // modifiable créneau par créneau. Valeur proposée, à valider (docs/regles-a-valider.md).
  pauseParDefautMinutes: 30,
  // Date (AAAA-MM-JJ) à laquelle le fichier de commande des tickets restaurant a été généré, par mois (clé AAAA-MM) : sert de
  // « date de commande » dans l'export vers Nexus Gestion. Vide pour les mois commandés avant ce suivi.
  ticketsCommandesDates: {},
  ticketsCommandesInstants: {}, // instant exact de chaque commande (ISO), voir enregistrerCommandeTickets et calculerPointageTickets
  // Brief du 12/10/2026 (C1) : barème kilométrique de l'ENTREPRISE, par année et par motorisation, vide tant que
  // l'entreprise n'a pas saisi et confirmé ses valeurs ({ '2026': { valide: true, voiture: [...], moto: [...] } }).
  // Tant qu'il est vide, le barème indicatif de la plateforme (BAREMES_KILOMETRIQUES) sert de repli, signalé non validé.
  baremesKilometriques: {},
  // Brief du 12/10/2026 (C1) : justificatif (photo ou fichier) obligatoire pour soumettre toute note de frais. Désactivé,
  // les règles par catégorie (obligatoire / au-delà d'un seuil) s'appliquent comme auparavant.
  justificatifNoteFraisObligatoire: true,
  // Brief du 12/10/2026 (C2) : tolérance (minutes) avant de signaler un retard, un départ anticipé ou un dépassement
  // entre le pointage et le quart planifié. Valeur proposée, à valider (docs/regles-a-valider.md).
  pointageToleranceMinutes: 10,
  // Brief du 12/10/2026 (C3) : nombre de jours avant la clôture d'un compteur à partir duquel un rappel prévient
  // d'une perte de congés (un second rappel part 14 jours avant, quel que soit ce délai).
  delaiRappelPerteCongesJours: 60,
  // Retour du 21/10/2026 : date (AAAA-MM-JJ) jusqu'à laquelle le mode « mise en service » est actif (vide : inactif). Pendant ce mode, le
  // RH peut corriger ses propres congés et compteurs ; activé et désactivé par le seul propriétaire, tracé dans le journal d'audit.
  miseEnServiceJusquau: '',
  // Étapes de la « Prise en main » cochées à la main : { verification: true, ... } (les autres étapes se déduisent des données).
  priseEnMainEtapes: {},
  // Revue du 13/10/2026 : carence du maintien de salaire par l'employeur en maladie ordinaire (jours). 7 = à partir du 8e jour (D1226-3) ; distinct des 3 jours de carence des IJ Sécurité sociale. Valeur à valider (docs/regles-a-valider.md).
  carenceMaintienMaladieJours: 7,
  // Avertissement « couleurs remplacées » déjà lu dans Paramètres > Couleurs.
  couleursAvertissementVu: false,
  // Réacceptation des conditions (audit du 02/12/2026) : dernière acceptation par le propriétaire et journal de toutes les acceptations ({ version, date, parId, parNom, parEmail, origine }).
  acceptationConditions: null,
  historiqueAcceptationsConditions: [],
  // Audit du 26/11/2026 (lot B) : validation des valeurs légales par l'entreprise ({ [id]: { validePar, valideLe, verifieLe } }) et délai d'alerte quand une vérification est ancienne.
  valeursLegalesSuivi: {},
  valeursLegalesAlerteMois: 12,
  // Audit du 26/11/2026 : mention de réserve unique, affichée partout où Nexus donne une information juridique ou un calcul indicatif (Paramètres, Mentions de réserve).
  mentionReserveTexte: '',
  mentionReserveDate: '2026-11-27',
  // Audit du 26/11/2026 : la commande de titres-restaurant doit être soumise par une personne et validée par une autre (si au moins deux personnes ont le droit de l'envoyer).
  ticketsCommandeDoubleValidation: true,
  ticketsCommandesAValider: {},
  // Audit du 26/11/2026 : SMIC brut mensuel (35 h) qui sert au plafond des IJ (1,4 SMIC depuis le 01/04/2025). À mettre à jour à chaque revalorisation ; valeur par défaut non validée.
  smicMensuelBrut: null,
  // Audit du 26/11/2026 (loi n° 2025-989 du 24/10/2025) : entretien de parcours professionnel dans l'année qui suit l'arrivée, puis tous les 4 ans ; état des lieux récapitulatif tous les 8 ans. Réglables (un accord peut prévoir mieux, jamais plus de 4 ans).
  entretienProfessionnelPremierAnnees: 1,
  entretienProfessionnelPeriodiciteAnnees: 4,
  bilanRecapitulatifAnnees: 8,
  // Audit du 26/11/2026 : calcul corrigé du solde de congés (un jour pris pendant la période close ne s'impute plus deux fois). Désactivé tant que l'expert-comptable n'a pas validé le comparatif des soldes (Tableau des compteurs).
  soldeCongesSansDoubleDecompte: false,
  // Brief du 12/10/2026 (B1) : congés par anticipation. 'interdit' : une demande ne peut pas dépasser le solde
  // immédiatement disponible ; 'autorise_acquis_a_date' : elle peut aller jusqu'aux jours déjà acquis à date sur la
  // période en cours. Règle à valider (docs/regles-a-valider.md) — le code ne tranche pas la question juridique.
  // Défaut 'sans_controle' (comportement d'avant le 12/10) : un défaut « interdit » refusait TOUTE demande d'un salarié sans
  // période close (embauché en octobre : solde disponible 0 jusqu'au 1er juin) — régression pour les entreprises existantes.
  congesAnticipation: 'sans_controle',
  // Brief du 12/10/2026 (B4) : seuils des alertes NON bloquantes du planning. Valeurs par défaut = seuils légaux
  // de repli (L3121-18, L3121-20, L3131-1, L3132-2), relevables ou abaissables par accord/convention — à faire
  // valider (docs/regles-a-valider.md). Alerte dimanche désactivée : de nombreuses dérogations existent.
  planningDureeMaxQuotidienneHeures: 10,
  planningDureeMaxHebdomadaireHeures: 48,
  planningReposQuotidienHeures: 11,
  planningReposHebdomadaireHeures: 35,
  planningAlerteDimanche: false,
  teletravailQuotaSemaine: 2,
  categoriesFrais: ['Transport', 'Repas', 'Hébergement', 'Fournitures', 'Kilométrique', 'Autre'],
  // §retour Betty du 07/09/2026 (points 4/11/12) : réglages PAR CATÉGORIE de notes de frais — clé =
  // nom de catégorie (chaîne de categoriesFrais), absent = aucune contrainte particulière.
  //   justificatifObligatoire: bool — jamais de note sans pièce jointe pour cette catégorie.
  //   seuilJustificatif: number|null — justificatif requis seulement au-delà de ce montant.
  //   plafond: number|null — avertissement (jamais un blocage) à la saisie au-delà de ce montant.
  //   tvaDeductible: bool (défaut true si absent) — simple indicateur, PAS une tentative d'encoder la
  //   règle fiscale française réelle (carburant/réception/cadeaux ont des règles propres) : à
  //   confirmer avec l'expert-comptable, comme les autres calculs légaux du fichier.
  categoriesFraisConfig: {},
  ticketsValeurFaciale: 9,
  ticketsPartEmployeurPct: 60,
  ticketsInclureTeletravail: true,
  // §retour Betty du 22/09/2026 (Tickets restaurant, défaut 1.1, "un réglage d'entreprise,
  // distribution en début ou en fin de mois") : n'affecte jamais le calcul lui-même (toujours le
  // mois COMPLET, voir calculateTicketsRestaurant) — seulement le mois proposé par défaut à
  // l'ouverture de l'écran (voir renderTicketsHub) : 'debut' propose le mois SUIVANT (on commande
  // d'avance), 'fin' propose le mois EN COURS (on attend qu'il soit presque écoulé).
  ticketsDistribution: 'fin', // 'debut' | 'fin'
  // Commande Swile (24/11/2026) : code client (nom du fichier à déposer, ex. CZPUAQ) et valeur de la colonne MATRICULE du fichier ('nom' : le nom de famille, comme le fichier fourni par Swile ; 'matricule' : le matricule Nexus).
  ticketsSwileCodeClient: '',
  ticketsSwileMatricule: 'nom',
  // Chaînes de validation par défaut (voir advanceWorkflow) : modifiables dans Paramètres.
  // workflowCongesDefault sert de modèle pré-rempli à la création d'un nouveau type de congé.
  workflowCongesDefault: ['manager', 'rh'],
  workflowTeletravail: ['manager'],
  workflowFrais: ['manager', 'comptabilite'],
  categoriesDocuments: ['Contrat', 'Avenant', 'Permis', 'CNI', 'Passeport', 'Titre de séjour', 'Visite médicale', 'Habilitation', 'Autorisation de conduite', 'Diplôme', 'Attestation', 'Bulletin de paie', 'Mutuelle', 'Prévoyance cadre', 'Prévoyance non-cadre', 'Convention collective', 'Formation', 'Autre'],
  // §retour Betty du 14/09/2026 (Module RH point 5, "alertes de renouvellement complètes") : seuil
  // (en jours avant l'échéance) déclenchant le badge d'alerte sur TOUT document ayant une date
  // d'expiration (permis, habilitation, autorisation de conduite, visite médicale...) — voir
  // documentExpirationInfo, app.js. Un seul seuil pour l'entreprise entière en v1 (pas encore un
  // seuil différent par catégorie de document, chantier séparé si le besoin se confirme).
  delaiPrevenanceDocumentsJours: 30,
  // §retour Betty du 14/09/2026 (Planning point 2, "coût du planning en direct") : 0 = pas de
  // budget fixé (le coût s'affiche sans comparaison). N'a d'effet que si masseSalarialeActivee.
  budgetHebdomadairePlanningEuros: 0,
  // Jours fériés en plus des 11 fériés nationaux calculés automatiquement (getFrenchPublicHolidays)
  // — ex. jours fériés locaux (Alsace-Moselle), fermeture d'entreprise, pont. { date: 'AAAA-MM-JJ', label }.
  joursFeriesPersonnalises: [],
  // §8 sprint amélioration — personnalise un férié NATIONAL (jamais stocké tel quel, voir
  // getFrenchPublicHolidays) sans le dupliquer dans joursFeriesPersonnalises. Clé = date 'AAAA-MM-JJ'.
  feriesOverrides: {},
  // Règle d'un férié national pour TOUTES les années, par nom d'origine (revue du 09/12/2026, demande 28) : { 'Lundi de Pentecôte': { travaillable: true, exceptionsCategories: [] } }. La date de Pâques, de l'Ascension et de la Pentecôte change chaque année, une règle par date ne suivait pas.
  feriesReglesToutesAnnees: {},
  // Revue du 09/12/2026, demande 30 : colonnes de la préparation de paie et de l'export, { ordre: ['conges', ...], masquees: ['heuresSup', ...] }. Absent = ordre historique de chaque écran, rien de masqué.
  paieColonnes: null,
  // Retour du 20/11/2026 : noms personnalisés des fériés nationaux, par nom d'origine (valable pour toutes les années, la date de Pâques/Pentecôte changeant chaque année) : { 'Lundi de Pentecôte': 'Journée de solidarité' }.
  feriesNoms: {},
  // §9 sprint amélioration — fermetures d'entreprise (plage de dates, pas un jour isolé comme un
  // férié) : { id, nom, dateDebut, dateFin, exceptionsCategories }. Voir isJourTravaillePourSalarie().
  fermetures: [],
  // §10 sprint amélioration — voir makeEmptyCategorieSalarie()/deriveCategoriesSalarieFromStatutPro().
  categoriesSalarie: [],
  // Indicateurs sensibles du tableau de bord Propriétaire, désactivés par défaut (opt-in) :
  // la masse salariale, le genre et la pyramide des âges restent des données que l'entreprise
  // choisit de suivre ou non (cf. l'avertissement affiché juste au-dessus de ces cases à cocher).
  masseSalarialeActivee: false,
  suiviGenreActive: false,
  suiviAgeActive: false,
  // §34 — voir EXPORT_PAIE_MODELES ; exportPaieColonnes n'est utilisé que si exportPaieModele === 'personnalise'.
  exportPaieModele: 'generique',
  exportPaieColonnes: { conges: true, teletravail: true, tickets: true, frais: true },
  // Modèles de checklist d'intégration/de départ (demande du 18/08/2026) — copiés tels quels dans
  // employee.onboardingChecklist/offboardingChecklist au moment où la checklist démarre pour ce
  // salarié (voir ensureOnboardingChecklist/startOffboardingChecklist, app.js) : modifier le modèle
  // ensuite n'affecte jamais les checklists déjà en cours, seulement les prochaines.
  onboardingChecklistTemplate: ['DPAE envoyée', 'Contrat de travail signé', 'Visite médicale d\'embauche planifiée', 'Badge/accès remis', 'Compte informatique créé', 'Mutuelle souscrite', 'Règlement intérieur remis'],
  offboardingChecklistTemplate: ['Matériel récupéré', 'Accès informatiques désactivés', 'Solde de tout compte préparé', 'Certificat de travail remis', 'Attestation Pôle emploi remise', 'Portabilité mutuelle/prévoyance signalée'],
  // §retour Betty du 17/09/2026 : un réglage unique ne reflétait pas la réalité — la périodicité du
  // suivi médical dépend du TYPE de suivi de chaque salarié (employee.suiviMedicalType, voir
  // makeEmptyEmployee), fixé par le Code du travail depuis la réforme de 2017 (décret 2016-1908) :
  // suivi simple (5 ans maximum), suivi adapté (plus court, à confirmer au cas par cas avec la
  // médecine du travail/l'expert-comptable — 3 ans ici à titre indicatif), suivi renforcé (4 ans
  // maximum entre deux visites du médecin, AVEC un rendez-vous intermédiaire par un professionnel de
  // santé à 2 ans — visiteMedicaleRenforceIntermediaireMois). Reste configurable (un accord de
  // branche peut imposer un délai plus court). Voir getUpcomingVisitesMedicales (app.js) : la toute
  // première visite (à l'embauche) reste fixée à 3 mois par la loi, non paramétrable, quel que soit
  // le type de suivi.
  visiteMedicaleSimpleMois: 60,
  visiteMedicaleAdapteMois: 36,
  visiteMedicaleRenforceMois: 48,
  visiteMedicaleRenforceIntermediaireMois: 24,
  // §retour Betty du 14/09/2026 (Congés, "rappel au retour + visite médicale") : durée d'un arrêt
  // de travail (maladie/accident) à partir de laquelle une visite de reprise devient obligatoire au
  // retour du salarié (Code du travail L4624-2-1). 30 jours = seuil le plus souvent cité, mais la
  // durée exacte dépend du type d'arrêt et a été modifiée par décret ces dernières années — VALEUR
  // INDICATIVE, à faire confirmer par votre médecine du travail/juriste avant de s'y fier, comme
  // tauxReposCompensateur ci-dessus pour les sujets paie. Une maladie professionnelle déclenche
  // toujours le rappel, quelle que soit sa durée (voir necessiteVisiteReprise, app.js) — seul cas où
  // ce seuil ne s'applique pas.
  seuilVisiteRepriseJours: 30,
  // Contingent annuel légal d'heures supplémentaires (Code du travail, à défaut d'accord de
  // branche/entreprise fixant un autre plafond) : 220h/salarié/an par défaut en 2026. Au-delà, un
  // repos compensateur obligatoire s'applique (taux variable selon l'effectif — voir
  // tauxReposCompensateur ci-dessous et getReposCompensateurSolde, app.js).
  contingentAnnuelHeuresSup: 220,
  // §retour QA du 26/08/2026 (point 7.21, "compteur en heures") : taux de conversion heures
  // supplémentaires -> repos compensateur, EN POURCENTAGE DE MAJORATION (25 = 1h travaillée devient
  // 1,25h de repos). Volontairement laissé à la charge de l'entreprise, jamais présumé par l'app :
  // le taux réel dépend de l'effectif, d'un accord de branche ou d'entreprise, et du régime retenu
  // (repos compensateur de remplacement vs contrepartie obligatoire en repos) — aucune valeur
  // générique ne serait correcte pour tout le monde. 25 par défaut (taux légal le plus courant pour
  // les 8 premières heures sup./semaine dans les entreprises de plus de 20 salariés, Code du travail
  // art. L3121-36), à vérifier et ajuster par chaque entreprise avec son gestionnaire de paie —
  // jamais une valeur à prendre pour argent comptant sans vérification.
  tauxReposCompensateur: 25,
  // §retour Betty du 11/09/2026 (point 4.3, "durée de conservation") : durée, en années après le
  // départ d'un salarié, avant que sa fiche ne soit anonymisée (jamais supprimée — voir
  // anonymize_departed_employees, 0049_retention_anonymisation.sql). 5 ans par défaut : ordre de
  // grandeur usuel pour un dossier RH (délai de prescription civile de droit commun, souvent cité
  // par la CNIL comme référence pour ce type de données) — VALEUR PAR DÉFAUT INDICATIVE, à faire
  // confirmer par votre juriste/DPO avant de s'y fier, exactement comme tauxReposCompensateur
  // ci-dessus pour les sujets paie. Modifiable par entreprise (Paramètres > Listes > Salariés).
  dureeConservationSalariesPartisAnnees: 5,
  // §retour Betty du 14/09/2026 (Embauche point 3, "conformité") : même principe que
  // dureeConservationSalariesPartisAnnees ci-dessus, mais pour une candidature RÉSOLUE (embauchée ou
  // archivée) — voir anonymize_stale_candidatures, 0055_embauche_pipeline_retention.sql. 2 ans =
  // ordre de grandeur usuel CNIL pour une candidature non retenue, PAS une durée officielle unique —
  // même réserve que ci-dessus, à faire confirmer par votre juriste/DPO.
  dureeConservationCandidaturesAnnees: 2,
  // Index de l'égalité professionnelle femmes-hommes (voir DB.enregistrerIndexEgalite) : { [année]:
  // { note, datePublication, mesuresCorrectives } }, une entrée par année civile déclarée.
  indexEgaliteProfessionnelle: {},
  // §retour Betty du 14/09/2026 (Rémunération point 5, "coût employeur complet") : pourcentage de
  // charges patronales à ajouter au salaire brut pour estimer le coût réel pour l'entreprise. 42% =
  // ordre de grandeur usuel non-cadre en France en 2026, PAS un taux officiel unique — varie en
  // réalité selon la convention collective, les effectifs et les exonérations (allègements
  // Fillon...) — exactement la même réserve que tauxReposCompensateur ci-dessous : une estimation à
  // affiner avec le gestionnaire de paie, jamais un calcul de cotisations à prendre pour argent
  // comptant.
  tauxChargesPatronalesEstime: 0.42,
  // Postes actuellement recrutés (demande du 17/08/2026) — gérés depuis l'écran Embauche (pas
  // Paramètres) via le même composant chip-add/remove que les listes de référence
  // (renderSettingsListCard/bindChipListEvents). Proposés au candidat sur la page publique de
  // candidature (get_company_public_info) — simple liste de libellés, comme `postes` ci-dessus,
  // pas une entité à part avec ID (un poste ouvert n'a pas besoin d'identité stable au-delà de son
  // libellé, une candidature garde le libellé choisi tel quel).
  postesOuverts: [],
  // §retour Betty du 18/09/2026 (point 2.2) : 35h était codée en dur à plusieurs endroits (nouvelle
  // fiche salarié, calculs temps partiel/RTT) au lieu de venir d'un réglage par entreprise — certes
  // la durée légale la plus courante, mais pas universelle (certaines conventions collectives fixent
  // une durée collective différente). Sert de valeur de référence pour calculer automatiquement le
  // pourcentage d'activité à partir des heures hebdomadaires saisies (voir calculerPourcentageActivite,
  // app.js) et préremplit horairesHebdo sur une nouvelle fiche.
  dureeHebdomadaireReferenceHeures: 35
};

/**
 * Structure complète d'une entreprise. Seven RH est conçu multi-entreprises dès
 * aujourd'hui (même s'il n'y en a qu'une seule en pratique) : chaque entreprise
 * porte l'intégralité de ses propres données, isolées des autres. Cela permettra
 * de vendre Seven RH à plusieurs clients sans réécrire l'application, et de migrer
 * plus tard vers une vraie API/base de données en ne changeant que cette couche.
 */
function makeEmptyCompany() {
  return {
    id: null,
    raisonSociale: '',
    logo: null,
    siret: '',
    tva: '',
    adresse: '',
    telephone: '',
    email: '',
    conventionCollective: 'Aucune',
    // §correctif retour QA du 27/08/2026 : obsolète — cette valeur n'était jamais persistée par
    // saveEmployees (seul saveCompanyProfile la pousse, jamais appelé à la création d'un salarié),
    // donc réinitialisée à chaque nouvelle session et source de matricules dupliqués. La numérotation
    // vient désormais d'un compteur atomique côté serveur (assign_matricule_number, voir
    // assignMatricule ci-dessous et 0040_matricule_atomique.sql) — ce champ ne sert plus qu'à ne pas
    // casser la lecture d'anciens blobs company déjà persistés.
    matriculeSeq: 0,
    abonnement: null, // §36, voir makeEmptyAbonnement()/migrateCompanyAbonnement()
    etablissements: [],
    employees: [],
    services: [],
    shifts: [], // Planning par postes (§10/09/2026), voir shiftRepository, computeShiftHeures()
    pointages: [], // Pointeuse QR (§11/09/2026), voir pointageRepository, computeDureeTravailleeMinutes()

    settings: Object.assign({}, DEFAULT_SETTINGS),
    leaveTypes: [],
    leaveRequests: [],
    teleworkRequests: [],
    expenses: [],
    documents: [],
    supportTickets: [],
    schoolHolidays: null,
    auditLog: [],
    favorites: {}, // { [idDuSalariéConnecté]: [idsSalariésFavoris] }, personnel à chaque utilisateur, pas partagé
    notifications: []
  };
}

/** Entreprise de démonstration chargée au tout premier lancement. */
function seedCompany() {
  const company = makeEmptyCompany();
  return Object.assign(company, {
    id: generateId('company'),
    raisonSociale: 'Seven RH Demo',
    siret: '000 000 000 00000',
    tva: 'FR00 000000000',
    adresse: '1 rue de la Paix, 75000 Paris',
    telephone: '01 23 45 67 89',
    email: 'contact@sevenrh-demo.fr',
    conventionCollective: 'Aucune',
    matriculeSeq: 6,
    employees: seedEmployees(),
    services: seedServices(),
    // §10/09/2026 : l'entreprise de démo est déjà entièrement curatée (salariés, congés...) — pas de
    // quart d'exemple auto-généré ici (voir seedExampleShifts, qui ne concerne que les entreprises
    // RÉELLES préexistantes n'ayant jamais eu le moindre quart).
    exampleShiftsSeeded: true,
    leaveTypes: seedLeaveTypes(),
    schoolHolidays: seedSchoolHolidays(),
    documentTemplates: seedDocumentTemplatesDefaut()
  });
}

/** Ajoute un établissement principal par défaut aux entreprises créées avant l'existence de ce
 * concept (§12), et rattache tout salarié qui n'en a pas encore un — migration idempotente et sans
 * perte de données (ne touche à rien si l'entreprise a déjà au moins un établissement). Appelée
 * par DB.init(), pour ne jamais laisser une entreprise sans établissement. */
function migrateCompanyEtablissements(company) {
  if (company.etablissements && company.etablissements.length > 0) return false;
  const etab = Object.assign(makeEmptyEtablissement(), {
    id: generateId('etab'),
    nom: 'Siège',
    adresse: company.adresse || '',
    telephone: company.telephone || '',
    email: company.email || '',
    principal: true,
    actif: true
  });
  company.etablissements = [etab];
  company.employees.forEach(e => { if (!e.etablissementId) e.etablissementId = etab.id; });
  return true;
}

/** Ajoute `categorie` ('conge' §14 | 'autre' §15) aux types de congés créés avant l'existence de ce
 * champ. Heuristique par nom pour les 2 types "congés classiques" (congés payés, RTT) ; tout le
 * reste (dont ancienneté, cf. migrateAncienneteVersAutresAbsences) devient 'autre' par défaut —
 * l'entreprise peut reclasser ensuite depuis Paramètres. Idempotent : ne touche à rien si un type a
 * déjà une catégorie. */
function migrateLeaveTypeCategories(company) {
  const CONGE_NAMES = ['congés payés', 'rtt'];
  let changed = false;
  (company.leaveTypes || []).forEach(t => {
    if (t.categorie) return;
    t.categorie = CONGE_NAMES.includes(t.nom.trim().toLowerCase()) ? 'conge' : 'autre';
    changed = true;
  });
  return changed;
}

/** §correctif retour QA du 26/08/2026 (point 2) : les migrations client ci-dessous
 * (migrateAncienneteVersAutresAbsences etc.) ne s'appliquent qu'aux données déjà en cache
 * localStorage au moment de DB.init() — jamais à une entreprise hydratée depuis Supabase après une
 * VRAIE connexion (login/restoreSession/switchToSession/transferProprietaire/manageEmployeeAccount,
 * tous les appelants ci-dessous), qui remplacent directement _companiesCache sans jamais repasser
 * par DB.init(). C'est précisément pourquoi une entreprise réelle créée avant l'ajout du jeu de
 * types par défaut complet (ex. Seven Sept, retour du 26/08/2026) ne les a jamais vus apparaître :
 * aucune migration ne s'exécute jamais sur ses données réelles. Centralise donc l'appel à
 * hydrateCurrentCompany() ici, un seul endroit, plutôt que de dupliquer un appel de complément à
 * chacun des 7 emplacements où il était fait — risque d'en oublier un sinon.
 *
 * Les AUTRES migrations client (migrateCompanyAbonnement, migrateLeaveTypeSaisiParSalarie,
 * migrateAncienneteVersAutresAbsences) restent, elles, seulement dans DB.init() pour l'instant —
 * même limitation potentielle pour une entreprise réelle, non traitée ici volontairement (hors du
 * point signalé), à évaluer séparément. */
async function hydrateCurrentCompanyWithMigrations() {
  const company = await window.SupabaseSync.hydrateCurrentCompany();
  if (company) {
    // company._currentEmployeeId est déjà présent sur l'objet hydraté (voir les appelants), mais
    // this._currentEmployeeId (DB) ne l'est pas encore à ce stade — tous les appelants l'affectent
    // APRÈS avoir reçu ce retour. Retrouve donc l'utilisateur courant directement sur `company`.
    const currentUser = (company.employees || []).find(e => e.id === company._currentEmployeeId) || null;
    await ensureDefaultLeaveTypesBackfilled(company, currentUser);
    // §retour Betty du 18/09/2026 : la mise en forme des noms et la reprise du suivi médical
    // (getEmployees() ci-dessous) restaient purement locales — jamais un vrai envoi à Supabase,
    // puisque saveCurrentCompany n'écrit que le cache local. Voir ensureNomsPrenomsMigresVersServeur/
    // ensureVisitesMedicalesMigreesVersServeur pour le détail et le choix de ne jamais poser de
    // drapeau de complétude.
    await ensureNomsPrenomsMigresVersServeur(company, currentUser);
    await ensureVisitesMedicalesMigreesVersServeur(company, currentUser);
    await ensureCiviliteSexeMigresVersServeur(company, currentUser);
    await ensurePostesGenresBackfilled(company, currentUser);
    await ensureContratsTermineDateDepartAutoDeduite(company, currentUser);
    await ensureDocumentTemplatesAttestationCertificatBackfilled(company, currentUser);
    await ensureContratsBackfilled(company, currentUser);
    // §correctif du 10/09/2026 : contrairement aux AUTRES migrations client mentionnées ci-dessus
    // (restées seulement dans DB.init(), cache local), celle-ci corrige aussi une VRAIE connexion —
    // son absence a un impact fonctionnel silencieux et immédiat (la demi-journée ne peut jamais être
    // proposée pour un type qui ne l'a pas explicitement, voir migrateLeaveTypeAutoriserDemiJournee),
    // pas seulement un champ affiché différemment. Appliquée en mémoire pour tout le monde (mutation
    // sans risque, aucun id ni référence externe en jeu), poussée côté serveur seulement si
    // l'utilisateur a le droit d'écrire les types de congés (même garde que ensureDefaultLeaveTypesBackfilled).
    if (migrateLeaveTypeAutoriserDemiJournee(company) && currentUser && hasPermission(currentUser, PERMISSIONS.GERER_PARAMETRES)) {
      try {
        await window.SupabaseSync.pushLeaveTypes(company.leaveTypes, company.id);
      } catch (err) {
        console.error('migrateLeaveTypeAutoriserDemiJournee : échec de synchronisation, retentera à la prochaine connexion.', err);
      }
    }
    // §retour Betty du 10/09/2026 ("il y a plus de planning la [...] sans les salariés qu'il y a sur
    // la photo") : une entreprise réelle déjà existante n'a jamais eu le moindre quart — la grille
    // (regroupée par service, voir renderPlanningPostes) n'affiche alors que des cases vides. Sème
    // quelques quarts d'exemple avec les VRAIS salariés de l'entreprise (jamais les noms fictifs
    // d'une référence externe) pour que l'écran soit peuplé dès la première visite. shifts vit dans
    // le blob "profil entreprise" (pas de table dédiée, voir DB.saveShifts) — c'est donc
    // pushCompanyProfile qu'il faut rappeler ici, avec la MÊME liste de champs exclus que
    // saveCompanyProfile (un remplacement complet côté serveur, jamais une fusion : repousser un
    // sous-ensemble de champs effacerait le reste du blob déjà en base). Idempotent, poussé
    // seulement si le droit d'écrire les paramètres est présent.
    if (seedExampleShifts(company) && currentUser && hasPermission(currentUser, PERMISSIONS.GERER_PARAMETRES)) {
      try {
        const { id, raisonSociale, employees, etablissements, services, settings, leaveTypes, leaveRequests,
          teleworkRequests, expenses, documents, schoolHolidays, auditLog, favorites, notifications,
          brouillons, _currentEmployeeId, abonnement, delegationsRecues, supportTickets: _exTickets, entretiens: _exEntretiens, idees: _exIdees, moduleLicenses: _exLicences, formations: _exFormations, ...companyData } = company;
        await window.SupabaseSync.pushCompanyProfile(id, raisonSociale, companyData);
      } catch (err) {
        console.error('seedExampleShifts : échec de synchronisation, retentera à la prochaine connexion.', err);
      }
    }
  }
  return company;
}

/** Ajoute les types d'absence par défaut manquants (seedLeaveTypes) à une entreprise déjà créée
 * avant leur ajout au jeu par défaut complet — SANS jamais toucher à un type déjà présent, qu'il
 * soit actif ou non, ou déjà modifié par le client. Comparaison par nom (insensible à la casse),
 * seule clé stable disponible ici (les types par défaut n'ont pas d'identifiant fixe entre
 * entreprises).
 *
 * §correctif retour QA du 26/08/2026 (point B.2) : deux défauts corrigés.
 *   1. leave_types_write (RLS) exige gererParametres (RH/Propriétaire) — cette fonction tournait
 *      pourtant à CHAQUE connexion, quel que soit le rôle. Pour un salarié/manager, l'écriture
 *      Supabase était refusée, l'erreur avalée par le catch ci-dessous, et son CACHE LOCAL se
 *      retrouvait avec des types dont l'id n'existe pas en base — toute demande posée sur l'un
 *      d'eux était ensuite rejetée par le serveur (leave_types.id est une clé étrangère de
 *      leave_requests.type_id), sans qu'aucune trace ne remonte au-delà d'un "échec de
 *      synchronisation" générique. Ne tourne donc désormais que pour un utilisateur qui a
 *      RÉELLEMENT le droit d'écrire.
 *   2. La comparaison par nom seule ne distinguait pas "jamais eu ce type" de "l'a eu puis l'a
 *      supprimé volontairement" — un client retirant "Sans solde" le voyait ressusciter à la
 *      prochaine connexion RH. `company.defaultLeaveTypesSeeded` (liste APPEND-ONLY des noms déjà
 *      proposés au moins une fois, jamais retirée même si le type est ensuite supprimé) distingue
 *      maintenant les deux cas. */
async function ensureDefaultLeaveTypesBackfilled(company, currentUser) {
  if (!currentUser || !hasPermission(currentUser, PERMISSIONS.GERER_PARAMETRES)) return;

  const defaults = seedLeaveTypes();
  const allDefaultKeys = defaults.map(t => t.nom.trim().toLowerCase());
  const alreadySeeded = new Set(company.defaultLeaveTypesSeeded || []);
  const existingNames = new Set((company.leaveTypes || []).map(t => t.nom.trim().toLowerCase()));
  const manquants = defaults.filter(t => {
    const key = t.nom.trim().toLowerCase();
    return !existingNames.has(key) && !alreadySeeded.has(key);
  });

  const newSeededList = Array.from(new Set([...alreadySeeded, ...allDefaultKeys]));
  const seededChanged = newSeededList.length !== alreadySeeded.size;
  if (!manquants.length && !seededChanged) return;

  if (manquants.length) {
    const ordreDepart = (company.leaveTypes || []).reduce((max, t) => Math.max(max, t.ordre || 0), -1) + 1;
    manquants.forEach((t, i) => { t.ordre = ordreDepart + i; });
    company.leaveTypes = [...(company.leaveTypes || []), ...manquants];
  }
  company.defaultLeaveTypesSeeded = newSeededList;

  try {
    if (manquants.length) await window.SupabaseSync.pushLeaveTypes(company.leaveTypes, company.id);
    // defaultLeaveTypesSeeded est un champ d'ENTREPRISE (pas un type) — même exclusion de champs
    // que DB.saveCompanyProfile pour le pousser sans écraser le reste de companies.data, mais sans
    // son effet de bord de journalisation (ce marqueur interne n'a aucun intérêt dans le journal
    // d'audit du client).
    const { id, raisonSociale, employees, etablissements, services, settings, leaveTypes, leaveRequests,
      teleworkRequests, expenses, documents, schoolHolidays, auditLog, favorites, notifications,
      brouillons, _currentEmployeeId, abonnement, delegationsRecues, supportTickets: _exTickets, entretiens: _exEntretiens, idees: _exIdees, moduleLicenses: _exLicences, formations: _exFormations, ...companyData } = company;
    await window.SupabaseSync.pushCompanyProfile(id, raisonSociale, companyData);
  } catch (err) {
    // Échec silencieux volontaire (ex. hors ligne) : `company` reste correct EN MÉMOIRE pour cette
    // session, et la synchronisation sera retentée à la prochaine connexion (cette fonction est
    // idempotente, donc sans risque de doublon si elle se déclenche plusieurs fois).
    console.error('ensureDefaultLeaveTypesBackfilled : échec de synchronisation, retentera à la prochaine connexion.', err);
  }
}

/** §retour Betty du 18/09/2026 : contrepartie SERVEUR de la reprise de mise en forme des noms
 * (company.nomsPrenomsMigres, voir DB.getEmployees() plus bas) — celle-ci ne fait que du formatage
 * LOCAL, jamais un vrai envoi réseau. Sans cette fonction, un salarié gardait son ancien nom mal
 * formaté côté serveur pour toujours ; notify-request-email (Edge Function, ligne ~172) le relit
 * directement en base et envoyait par exemple "marie-caroline dupont : Congés payés" à un manager,
 * alors que l'écran affichait partout "Marie-Caroline DUPONT".
 *
 * Volontairement SANS drapeau de complétude : recalcule à CHAQUE connexion l'écart réel entre le nom
 * actuel et sa version formatée (comparaison de données, jamais un booléen qu'on se contente de
 * croire) — un coût négligeable (quelques comparaisons de chaînes par salarié), qui évite exactement
 * le défaut relevé sur company.nomsPrenomsMigres : un drapeau remonté par accident au serveur (ex.
 * via DB.saveCompanyProfile, qui pousse tout ce qui reste du blob entreprise) ne peut plus jamais
 * faire croire une correction déjà faite qui ne l'a en réalité pas été — il ne reste alors, par
 * construction, plus rien à corriger la fois suivante. Réservée à qui a le droit d'écrire les
 * salariés (MODIFIER_SALARIE) : sans ce garde-fou, l'écriture serait refusée par la RLS et l'erreur
 * avalée par le catch ci-dessous, exactement le défaut déjà corrigé fin août sur
 * ensureDefaultLeaveTypesBackfilled ci-dessus. */
async function ensureNomsPrenomsMigresVersServeur(company, currentUser) {
  if (!currentUser || !hasPermission(currentUser, PERMISSIONS.MODIFIER_SALARIE)) return;
  const modified = [];
  (company.employees || []).forEach(e => {
    const nom = e.nom ? formatNomFamille(e.nom) : e.nom;
    const prenom = e.prenom ? formatPrenom(e.prenom) : e.prenom;
    if (nom !== e.nom || prenom !== e.prenom) {
      e.nom = nom;
      e.prenom = prenom;
      modified.push(e);
    }
  });
  if (!modified.length) return;
  try {
    await window.SupabaseSync.pushEmployees({ added: [], modified }, company.id);
  } catch (err) {
    console.error('ensureNomsPrenomsMigresVersServeur : échec de synchronisation, retentera à la prochaine connexion.', err);
  }
}

/** Contrepartie serveur de la reprise du suivi médical (company.visitesMedicalesMigrees, voir
 * DB.getEmployees() plus bas) — même raisonnement, même choix de conception que
 * ensureNomsPrenomsMigresVersServeur juste au-dessus (aucun drapeau de complétude, réservée à
 * MODIFIER_SALARIE) : sans elle, l'historique converti à partir de l'ancien champ unique
 * dateDerniereVisiteMedicale ne quittait jamais ce navigateur. */
async function ensureVisitesMedicalesMigreesVersServeur(company, currentUser) {
  if (!currentUser || !hasPermission(currentUser, PERMISSIONS.MODIFIER_SALARIE)) return;
  const now = new Date().toISOString();
  const modified = [];
  (company.employees || []).forEach(e => {
    let changed = false;
    if (!e.suiviMedicalType) { e.suiviMedicalType = 'simple'; changed = true; }
    if (!Array.isArray(e.visitesMedicales)) { e.visitesMedicales = []; changed = true; }
    if (e.dateDerniereVisiteMedicale && !e.visitesMedicales.length) {
      e.visitesMedicales.push({
        id: generateId('visite'),
        date: e.dateDerniereVisiteMedicale,
        type: 'periodique',
        conclusion: '',
        dateProchaineEcheance: '',
        contreVisite: false,
        amenagements: '',
        commentaire: 'Reprise de l\'ancien champ "Dernière visite médicale" (migration du 17/09/2026), aucune donnée médicale n\'a été reprise.',
        pieceJointe: null,
        dateCreation: now,
        dateModification: now,
        auteurId: null
      });
      changed = true;
    }
    if (changed) modified.push(e);
  });
  if (!modified.length) return;
  try {
    await window.SupabaseSync.pushEmployees({ added: [], modified }, company.id);
  } catch (err) {
    console.error('ensureVisitesMedicalesMigreesVersServeur : échec de synchronisation, retentera à la prochaine connexion.', err);
  }
}

/** §retour Betty du 18/09/2026 (point 5) : "sexe (état civil)" devient obligatoire et le format de
 * civilite change ('M.'/'Mme' -> 'Madame'/'Monsieur'/'ne_pas_accorder'). Sans reprise, TOUT salarié
 * déjà existant perdrait sa mention de sexe sur le registre unique du personnel (obligation légale,
 * art. L1221-13) jusqu'à ce que quelqu'un rouvre sa fiche pour la renseigner à la main — l'ancien
 * civilite ('M.'/'Mme'), lui, était toujours renseigné et servait déjà (de fait) de mention de sexe
 * dans le registre avant ce changement (voir l'historique de openRegistreUniquePersonnelModal) :
 * assez fiable pour amorcer sexe une seule fois, jamais pour le réécrire ensuite si déjà renseigné.
 * Même conception que les deux fonctions ci-dessus (aucun drapeau de complétude, réservée à
 * MODIFIER_SALARIE, poussée réellement à Supabase). */
async function ensureCiviliteSexeMigresVersServeur(company, currentUser) {
  if (!currentUser || !hasPermission(currentUser, PERMISSIONS.MODIFIER_SALARIE)) return;
  const modified = [];
  (company.employees || []).forEach(e => {
    let changed = false;
    if (!e.sexe && (e.civilite === 'M.' || e.civilite === 'Mme')) {
      e.sexe = e.civilite === 'Mme' ? 'Femme' : 'Homme';
      changed = true;
    }
    if (e.civilite === 'M.') { e.civilite = 'Monsieur'; changed = true; }
    else if (e.civilite === 'Mme') { e.civilite = 'Madame'; changed = true; }
    if (changed) modified.push(e);
  });
  if (!modified.length) return;
  try {
    await window.SupabaseSync.pushEmployees({ added: [], modified }, company.id);
  } catch (err) {
    console.error('ensureCiviliteSexeMigresVersServeur : échec de synchronisation, retentera à la prochaine connexion.', err);
  }
}

/** §retour Betty du 18/09/2026 (point 5) : migre settings.postes du simple tableau de chaînes au
 * point médian ('Commercial·e') vers des entrées {neutre, masculin, feminin} (voir
 * DEFAULT_SETTINGS.postes) — une entreprise déjà créée avant ce changement a encore l'ancien
 * format. parsePosteGenre() fait de son mieux (meilleur effort, jamais une grammaire française
 * parfaite) ; le résultat reste modifiable à la main ensuite (Paramètres > Référentiels > Postes).
 * Même conception que les migrations ci-dessus (aucun drapeau de complétude, poussée réellement à
 * Supabase). */
async function ensurePostesGenresBackfilled(company, currentUser) {
  if (!currentUser || !hasPermission(currentUser, PERMISSIONS.GERER_PARAMETRES)) return;
  const settings = company.settings || {};
  const postes = settings.postes || [];
  if (!postes.length || postes.every(p => p && typeof p === 'object')) return;
  settings.postes = postes.map(p => (typeof p === 'string' ? { neutre: p, ...parsePosteGenre(p) } : p));
  company.settings = settings;
  try {
    await window.SupabaseSync.pushSettings(company.id, settings);
  } catch (err) {
    console.error('ensurePostesGenresBackfilled : échec de synchronisation, retentera à la prochaine connexion.', err);
  }
}

/** §retour Betty du 19/09/2026 (point 1.1, "date de départ et date de fin de contrat") : SEULE
 * dateDepart retire un salarié des effectifs/planning/paie/tickets restaurant (voir
 * isEmployedDuringPeriod/getEffectifActifAt, app.js) — dateFinContrat ne servait jusqu'ici qu'à
 * l'affichage et aux alertes, jamais reportée sur dateDepart. Un CDD/Intérim/Stage arrivé à échéance
 * sans dateDepart saisie restait donc compté présent indéfiniment (cas réel constaté : un an après
 * la fin du contrat). Reporte automatiquement dateFinContrat sur dateDepart dès que cette date est
 * ATTEINTE (jamais avant : un contrat dont la fin est encore à venir ne doit pas être marqué comme
 * parti par anticipation), et pose departAutoDeduit=true pour que ce report reste signalé (voir
 * getDataQualityIssues) jusqu'à relecture humaine — le contrat a pu en réalité être renouvelé, ce
 * qui rendrait ce report faux. Même conception que les migrations ci-dessus (aucun drapeau de
 * complétude : recalcule l'écart réel à chaque connexion, réservée à MODIFIER_SALARIE), sauf qu'elle
 * trace aussi une entrée d'audit (contrairement aux simples reformatages ci-dessus, celle-ci change
 * un fait métier réel — la date de sortie effective d'un salarié). */
async function ensureContratsTermineDateDepartAutoDeduite(company, currentUser) {
  if (!currentUser || !hasPermission(currentUser, PERMISSIONS.MODIFIER_SALARIE)) return;
  const today = toISODate(new Date());
  const modified = [];
  (company.employees || []).forEach(e => {
    const concerne = !e.archive && e.statut === 'Actif' &&
      (e.typeContrat === 'CDD' || e.typeContrat === 'Intérim' || e.typeContrat === 'Stage') &&
      e.dateFinContrat && e.dateFinContrat <= today && !e.dateDepart;
    if (!concerne) return;
    e.dateDepart = e.dateFinContrat;
    e.departAutoDeduit = true;
    modified.push(e);
  });
  if (!modified.length) return;
  // this.logAudit est hors de portée ici : cette fonction tourne AVANT que l'appelant ne remplace
  // this._companiesCache par `company` (voir hydrateCurrentCompanyWithMigrations et ses propres
  // appelants) — this.logAudit chercherait `company` dans un cache qui ne le contient pas encore.
  // appendAuditLogEntry (import direct, prend `company` en paramètre) fait la même chose sans ce
  // besoin. auteur = "Système" plutôt que currentUser : personne n'a réellement pris cette décision,
  // ce serait mentir sur qui a fait quoi dans le journal.
  const entries = modified.map(e => appendAuditLogEntry(company, 'Modification', 'Salarié', `${e.prenom} ${e.nom}`,
    `Date de départ déduite automatiquement de la fin de contrat (${formatDate(e.dateFinContrat)}), si le contrat a en réalité été renouvelé, effacez cette date de départ et mettez à jour le type/la date de fin de contrat.`,
    'Système (report automatique)'));
  try {
    await window.SupabaseSync.pushEmployees({ added: [], modified }, company.id);
    await Promise.all(entries.map(entry => window.SupabaseSync.pushAuditLogEntry(entry, company.id)));
  } catch (err) {
    console.error('ensureContratsTermineDateDepartAutoDeduite : échec de synchronisation, retentera à la prochaine connexion.', err);
  }
}

/** Contrepartie de seedDocumentTemplatesDefaut() ci-dessus pour une entreprise déjà existante,
 * créée avant ce changement — même patron que ensureDefaultLeaveTypesBackfilled : un drapeau
 * APPEND-ONLY (company.defaultDocumentTemplatesSeeded, jamais retiré même si le client supprime
 * ensuite le modèle) pour ne jamais ressusciter un modèle explicitement supprimé. Comparaison par
 * `cle` (stable), jamais par `nom` (que le client peut renommer sans que ça doive re-déclencher un
 * second seed). */
async function ensureDocumentTemplatesAttestationCertificatBackfilled(company, currentUser) {
  if (!currentUser || !hasPermission(currentUser, PERMISSIONS.GERER_PARAMETRES)) return;

  const defaults = seedDocumentTemplatesDefaut();
  const alreadySeeded = new Set(company.defaultDocumentTemplatesSeeded || []);
  const existingCles = new Set((company.documentTemplates || []).map(t => t.cle).filter(Boolean));
  const manquants = defaults.filter(t => !existingCles.has(t.cle) && !alreadySeeded.has(t.cle));

  const newSeededList = Array.from(new Set([...alreadySeeded, ...defaults.map(t => t.cle)]));
  const seededChanged = newSeededList.length !== alreadySeeded.size;
  if (!manquants.length && !seededChanged) return;

  if (manquants.length) company.documentTemplates = [...(company.documentTemplates || []), ...manquants];
  company.defaultDocumentTemplatesSeeded = newSeededList;

  try {
    // documentTemplates/defaultDocumentTemplatesSeeded font partie du blob entreprise (pas exclus
    // ci-dessous) : ce seul appel les pousse tous les deux, comme le fait déjà DB._pushCompanyDataBlob
    // (jamais accessible ici via `this`, ce contexte tourne avant que l'appelant ne remplace
    // this._companiesCache par `company` — même contrainte que ensureContratsTermineDateDepartAutoDeduite).
    const { id, raisonSociale, employees, etablissements, services, settings, leaveTypes, leaveRequests,
      teleworkRequests, expenses, documents, schoolHolidays, auditLog, favorites, notifications,
      brouillons, _currentEmployeeId, abonnement, delegationsRecues, supportTickets: _exTickets, entretiens: _exEntretiens, idees: _exIdees, moduleLicenses: _exLicences, formations: _exFormations, ...companyData } = company;
    await window.SupabaseSync.pushCompanyProfile(id, raisonSociale, companyData);
  } catch (err) {
    console.error('ensureDocumentTemplatesAttestationCertificatBackfilled : échec de synchronisation, retentera à la prochaine connexion.', err);
  }
}

/** §retour Betty du 19/09/2026 (point 1.3, "intercalaire Contrat") : reconstitue un "contrat n°1"
 * pour une fiche déjà existante (créée avant ce changement), à partir de ses champs à plat déjà
 * renseignés — aucune perte : dateEmbauche/typeContrat/tempsTravail/salaireBrutMensuel restent
 * exactement ce qu'ils étaient, simplement recopiés dans le premier contrat de la suite. Idempotence
 * par simple longueur (comme migrateCompanyEtablissements) plutôt qu'un drapeau séparé : une fois
 * qu'UN contrat existe (par ce backfill ou par un vrai DB.addContrat), ne retouche plus jamais rien. */
async function ensureContratsBackfilled(company, currentUser) {
  if (!currentUser || !hasPermission(currentUser, PERMISSIONS.MODIFIER_SALARIE)) return;

  const modified = [];
  (company.employees || []).forEach(e => {
    if (e.contrats && e.contrats.length) return;
    e.contrats = [Object.assign(makeEmptyContrat(), {
      id: generateId('contrat'),
      dateDebut: e.dateEmbauche || '', dateFin: e.dateFinContrat || '', typeContrat: e.typeContrat || '',
      tempsTravail: e.tempsTravail || 'Temps plein',
      pourcentageActivite: e.pourcentageActivite != null ? e.pourcentageActivite : 100,
      horairesHebdo: e.horairesHebdo != null ? e.horairesHebdo : 35,
      forfait: e.forfait || 'Aucun', salaireBrutMensuel: e.salaireBrutMensuel || 0,
      dateCreation: new Date().toISOString()
    })];
    modified.push(e);
  });
  if (!modified.length) return;

  try {
    await window.SupabaseSync.pushEmployees({ added: [], modified }, company.id);
  } catch (err) {
    console.error('ensureContratsBackfilled : échec de synchronisation, retentera à la prochaine connexion.', err);
  }
}

/** Évolution Sprint SIRH premium (§1) : le menu "Congés" ne doit plus contenir QUE congés payés/RTT
 * — "Ancienneté" bascule dans "Autres absences", pour les entreprises déjà créées avant ce
 * changement (la nouvelle valeur par défaut de seedLeaveTypes() couvre les nouvelles entreprises).
 * Idempotent : ne change que le type "Ancienneté" encore classé 'conge'. */
function migrateAncienneteVersAutresAbsences(company) {
  let changed = false;
  (company.leaveTypes || []).forEach(t => {
    if (t.nom.trim().toLowerCase() === 'ancienneté' && t.categorie === 'conge') {
      t.categorie = 'autre';
      changed = true;
    }
  });
  return changed;
}

/** Ajoute saisiParSalarie (§15) aux types créés avant l'existence de ce champ — "Maladie" seul
 * repasse à false par défaut (§24 : "saisis uniquement par le service RH"), le reste garde true
 * (comportement actuel inchangé) : l'entreprise peut reclasser ensuite depuis Paramètres. */
function migrateLeaveTypeSaisiParSalarie(company) {
  let changed = false;
  (company.leaveTypes || []).forEach(t => {
    if ('saisiParSalarie' in t) return;
    t.saisiParSalarie = t.nom.trim().toLowerCase() !== 'maladie';
    changed = true;
  });
  return changed;
}

/** §demande Betty du 10/09/2026 ("poser une demi-journée") : le champ existe depuis longtemps
 * (updateLeaveRequestHints, app.js — n'affiche le sélecteur demi-journée que si
 * type.autoriserDemiJournee est vrai), défaut true pour un type CRÉÉ maintenant (makeEmptyLeaveType)
 * — mais un type créé AVANT l'ajout de ce champ n'a jamais eu l'occasion de le recevoir, donc
 * `undefined`/falsy, et la demi-journée ne s'affiche alors JAMAIS pour lui, sans le moindre message :
 * exactement le cas d'une entreprise réelle plus ancienne que ce champ (Seven Sept elle-même). */
function migrateLeaveTypeAutoriserDemiJournee(company) {
  let changed = false;
  (company.leaveTypes || []).forEach(t => {
    if ('autoriserDemiJournee' in t) return;
    t.autoriserDemiJournee = true;
    changed = true;
  });
  return changed;
}

/** Ajoute un abonnement par défaut (§36, offre "Essai gratuit") aux entreprises créées avant
 * l'existence de ce champ. Idempotent : ne touche à rien si l'entreprise a déjà un abonnement. */
function migrateCompanyAbonnement(company) {
  if (company.abonnement) return false;
  company.abonnement = makeEmptyAbonnement();
  return true;
}

// ---------------------------------------------------------------------------
// Planning par postes (§demande Betty du 10/09/2026) — quarts récurrents hebdomadaires (jour de
// semaine + horaire, PAS une date précise : un modèle de planning type, pas un planning daté
// définitivement). §correctif du 10/09/2026 ("il faut que ce soit le service à cet endroit") : le
// premier jet regroupait les quarts par "Position" (Caisse, Commis...), un concept de PLANNING créé
// spécifiquement pour cet écran (distinct de employee.poste, l'intitulé de poste du salarié). Betty a
// demandé à utiliser à la place le SERVICE déjà présent sur la fiche salarié (voir employee.service,
// serviceRepository) — la "Position" est donc entièrement retirée : un quart n'est plus rattaché
// qu'à un salarié. Pas de champ couleur par service (contrairement à la maquette envoyée) : Betty a
// confirmé garder bleu marine + or, voir seven_rh_design_palette_rule.
// ---------------------------------------------------------------------------

/** Phrase affichée sous le total d'heures du planning : la règle de pause réellement appliquée aux créneaux
 * comptés (brief du 12/10/2026, A1 — le total « 21,50 h » restait incompréhensible sans elle). */
function resumePausesDeduites(shifts) {
  const liste = (shifts || []).map(s => Number(s.pauseMinutes) || 0);
  if (!liste.length) return '';
  const min = Math.min(...liste);
  const max = Math.max(...liste);
  if (max === 0) return 'aucune pause déduite';
  if (min === max) return 'pause déduite : ' + min + ' min par créneau';
  return 'pauses déduites : de ' + min + ' à ' + max + ' min selon les créneaux';
}

function makeEmptyShift() {
  return { id: null, employeeId: null, weekday: 'Lun', heureDebut: '09:00', heureFin: '17:00', pauseMinutes: 30 };
}

// ---------------------------------------------------------------------------
// Contrôles légaux de durée du travail (§retour Betty du 14/09/2026, revue concurrentielle,
// Planning point 1, "le planning doit refuser ou au moins signaler en rouge") : calculés sur le
// modèle hebdomadaire RÉCURRENT (shifts) traité comme un cycle qui se répète — le repos entre
// dimanche et lundi de la semaine suivante est vérifié comme celui entre deux jours consécutifs
// quelconques. Jamais un blocage : les violations sont signalées (renderPlanningPostes, app.js),
// jamais empêchées, pour laisser le manager corriger lui-même en connaissance de cause.
// ---------------------------------------------------------------------------

const JOURS_SEMAINE_PLANNING = ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam', 'Dim'];
const REPOS_QUOTIDIEN_MIN_MINUTES = 11 * 60; // Code du travail L3131-1
const REPOS_HEBDOMADAIRE_MIN_MINUTES = 35 * 60; // L3132-2 (24h) + L3131-1 (11h)
const DUREE_MAX_QUOTIDIENNE_MINUTES = 10 * 60; // L3121-18 (repli légal, dérogeable par accord/convention)
const DUREE_MAX_HEBDOMADAIRE_MINUTES = 48 * 60; // L3121-20 (plafond absolu)
const SEUIL_PAUSE_OBLIGATOIRE_MINUTES = 6 * 60; // L3121-16
const PAUSE_OBLIGATOIRE_MIN_MINUTES = 20;

function shiftPlagesMinutes(shift) {
  const [dh, dm] = shift.heureDebut.split(':').map(Number);
  const [fh, fm] = shift.heureFin.split(':').map(Number);
  return { debut: dh * 60 + dm, fin: fh * 60 + fm };
}

function getShiftsParJour(employeeId, shifts) {
  const parJour = {};
  JOURS_SEMAINE_PLANNING.forEach(jour => {
    parJour[jour] = shifts.filter(s => s.employeeId === employeeId && s.weekday === jour)
      .slice().sort((a, b) => a.heureDebut.localeCompare(b.heureDebut));
  });
  return parJour;
}

function seuilsPlanningParDefaut() {
  return {
    dureeMaxQuotidienne: DUREE_MAX_QUOTIDIENNE_MINUTES, dureeMaxHebdomadaire: DUREE_MAX_HEBDOMADAIRE_MINUTES,
    reposQuotidien: REPOS_QUOTIDIEN_MIN_MINUTES, reposHebdomadaire: REPOS_HEBDOMADAIRE_MIN_MINUTES, alerteDimanche: false
  };
}

/** Seuils (en minutes) lus dans les réglages de l'entreprise ; une valeur absente ou invalide retombe sur le seuil légal. */
function seuilsPlanningDepuisReglages(settings) {
  const s = settings || {};
  const heures = (valeur, repli) => { const n = Number(valeur); return Number.isFinite(n) && n > 0 ? Math.round(n * 60) : repli; };
  const defauts = seuilsPlanningParDefaut();
  return {
    dureeMaxQuotidienne: heures(s.planningDureeMaxQuotidienneHeures, defauts.dureeMaxQuotidienne),
    dureeMaxHebdomadaire: heures(s.planningDureeMaxHebdomadaireHeures, defauts.dureeMaxHebdomadaire),
    reposQuotidien: heures(s.planningReposQuotidienHeures, defauts.reposQuotidien),
    reposHebdomadaire: heures(s.planningReposHebdomadaireHeures, defauts.reposHebdomadaire),
    alerteDimanche: Boolean(s.planningAlerteDimanche)
  };
}

/** Vérifie l'ensemble des règles ci-dessus pour UN salarié sur son modèle hebdomadaire. Retourne un
 * tableau de violations ({ type, jour?, message }), jamais lui-même bloquant. `seuils` (minutes, voir
 * seuilsPlanningDepuisReglages) est optionnel : sans lui, ce sont les seuils légaux de repli. */
function verifierControlesLegauxPlanning(employeeId, shifts, seuils) {
  const seuil = Object.assign(seuilsPlanningParDefaut(), seuils || {});
  const heuresTxt = (minutes) => round2(minutes / 60);
  const violations = [];
  const parJour = getShiftsParJour(employeeId, shifts);
  let totalHebdoMinutes = 0;

  JOURS_SEMAINE_PLANNING.forEach(jour => {
    const shiftsDuJour = parJour[jour];
    if (!shiftsDuJour.length) return;
    const dureeTravailleeMinutes = shiftsDuJour.reduce((sum, s) => sum + Math.round(computeShiftHeures(s) * 60), 0);
    totalHebdoMinutes += dureeTravailleeMinutes;
    if (dureeTravailleeMinutes > seuil.dureeMaxQuotidienne) {
      violations.push({ type: 'duree-max-quotidienne', jour, message: `${jour} : ${round2(dureeTravailleeMinutes / 60)} h travaillées, au-delà des ${heuresTxt(seuil.dureeMaxQuotidienne)} h maximum${seuil.dureeMaxQuotidienne === DUREE_MAX_QUOTIDIENNE_MINUTES ? ' légales' : ' paramétrées'} par jour (L3121-18).` });
    }
    if (dureeTravailleeMinutes > SEUIL_PAUSE_OBLIGATOIRE_MINUTES) {
      const pauseTotale = shiftsDuJour.reduce((sum, s) => sum + (s.pauseMinutes || 0), 0);
      if (pauseTotale < PAUSE_OBLIGATOIRE_MIN_MINUTES) {
        violations.push({ type: 'pause-obligatoire', jour, message: `${jour} : plus de 6 h de travail sans au moins 20 minutes de pause (L3121-16).` });
      }
    }
    const debut = Math.min(...shiftsDuJour.map(s => shiftPlagesMinutes(s).debut));
    const fin = Math.max(...shiftsDuJour.map(s => shiftPlagesMinutes(s).fin));
    if (fin - debut > 24 * 60 - seuil.reposQuotidien) {
      violations.push({ type: 'amplitude', jour, message: `${jour} : amplitude de ${round2((fin - debut) / 60)} h entre le premier début et le dernier départ, incompatible avec les ${heuresTxt(seuil.reposQuotidien)} h de repos quotidien (L3131-1).` });
    }
  });

  if (totalHebdoMinutes > seuil.dureeMaxHebdomadaire) {
    violations.push({ type: 'duree-max-hebdomadaire', message: `${round2(totalHebdoMinutes / 60)} h sur la semaine, au-delà des ${heuresTxt(seuil.dureeMaxHebdomadaire)} h maximum${seuil.dureeMaxHebdomadaire === DUREE_MAX_HEBDOMADAIRE_MINUTES ? ' absolues' : ' paramétrées'} (L3121-20).` });
  }

  for (let i = 0; i < 7; i++) {
    const jourA = JOURS_SEMAINE_PLANNING[i];
    const jourB = JOURS_SEMAINE_PLANNING[(i + 1) % 7];
    const shiftsA = parJour[jourA];
    const shiftsB = parJour[jourB];
    if (!shiftsA.length || !shiftsB.length) continue;
    const finA = Math.max(...shiftsA.map(s => shiftPlagesMinutes(s).fin));
    const debutB = Math.min(...shiftsB.map(s => shiftPlagesMinutes(s).debut));
    const reposMinutes = (24 * 60 - finA) + debutB;
    if (reposMinutes < seuil.reposQuotidien) {
      violations.push({ type: 'repos-quotidien', jour: jourB, message: `${jourA} → ${jourB} : seulement ${round2(reposMinutes / 60)} h de repos entre les deux journées, en dessous des ${heuresTxt(seuil.reposQuotidien)} h minimum (L3131-1).` });
    }
  }

  // Pas de "< 7" ici : travailler les 7 jours de la semaine est justement le cas le plus grave
  // (aucune coupure possible), il doit être détecté, pas ignoré.
  const joursTravailles = JOURS_SEMAINE_PLANNING.filter(j => parJour[j].length);
  if (joursTravailles.length > 0) {
    let plusGrandeCoupureMinutes = 0;
    for (let i = 0; i < 7; i++) {
      const jourA = JOURS_SEMAINE_PLANNING[i];
      if (!parJour[jourA].length) continue;
      const finA = Math.max(...parJour[jourA].map(s => shiftPlagesMinutes(s).fin));
      let minutesEcoulees = 24 * 60 - finA;
      for (let decalage = 1; decalage <= 7; decalage++) {
        const jourSuivant = JOURS_SEMAINE_PLANNING[(i + decalage) % 7];
        if (parJour[jourSuivant].length) {
          const debutSuivant = Math.min(...parJour[jourSuivant].map(s => shiftPlagesMinutes(s).debut));
          minutesEcoulees += debutSuivant;
          break;
        }
        minutesEcoulees += 24 * 60;
      }
      plusGrandeCoupureMinutes = Math.max(plusGrandeCoupureMinutes, minutesEcoulees);
    }
    if (plusGrandeCoupureMinutes < seuil.reposHebdomadaire) {
      violations.push({ type: 'repos-hebdomadaire', message: `Aucune coupure d'au moins ${heuresTxt(seuil.reposHebdomadaire)} h consécutives sur la semaine (la plus longue fait ${round2(plusGrandeCoupureMinutes / 60)} h) : repos hebdomadaire minimum non respecté (L3132-2).` });
    }
  }

  // Alerte optionnelle (désactivée par défaut) : travail le dimanche. Signalement seulement, jamais un blocage —
  // de nombreuses dérogations au repos dominical existent selon l'activité (L3132-12 et suivants).
  if (seuil.alerteDimanche && parJour['Dim'].length) {
    violations.push({ type: 'dimanche', jour: 'Dim', message: 'Dim : quart programmé le dimanche : vérifiez que votre activité ou votre convention prévoit une dérogation au repos dominical (L3132-3).' });
  }

  return violations;
}

/** §retour Betty du 14/09/2026 (Pointeuse QR point 5, "écarts et alertes") : compare le quart
 * PRÉVU (planning) au pointage RÉEL d'un jour donné — retards, oublis, dépassements. `tolerance`
 * (minutes) évite de signaler un simple bruit de quelques minutes comme un vrai écart. Retourne un
 * tableau de constats, jamais un jugement pré-formaté ("mauvais salarié") — juste les faits, au
 * manager d'apprécier. */
function calculerEcartsPointageJour(employeeId, dateStr, weekday, shifts, pointagesJour, toleranceMinutes, options) {
  const opts = options || {};
  const tolerance = toleranceMinutes == null ? 10 : toleranceMinutes;
  // Brief du 12/10/2026 (C2) : congé, télétravail, jour férié ou fermeture (calculé par l'appelant) : le quart
  // planifié ne donne lieu à aucun écart — un salarié absent n'est pas en « oubli » de pointage.
  if (opts.absentCeJour) return [];
  const creneauxDuJour = shifts.filter(s => s.employeeId === employeeId && s.weekday === weekday);
  if (!creneauxDuJour.length) return [];
  const enMinutes = (hhmm) => shiftPlagesMinutes({ heureDebut: hhmm, heureFin: hhmm }).debut;
  // Plusieurs créneaux le même jour (matin + après-midi) : la journée prévue va du premier début à la dernière fin ; comparer
  // à un seul créneau donnait un faux « dépassement » ou un faux « départ anticipé ».
  const debutsMin = creneauxDuJour.map(s => enMinutes(s.heureDebut));
  const finsMin = creneauxDuJour.map(s => enMinutes(s.heureFin));
  const debutPrevuMin = Math.min(...debutsMin);
  const finPrevueMin = Math.max(...finsMin);
  const shift = { heureDebut: creneauxDuJour.find(s => enMinutes(s.heureDebut) === debutPrevuMin).heureDebut, heureFin: creneauxDuJour.find(s => enMinutes(s.heureFin) === finPrevueMin).heureFin };
  // Jour EN COURS (opts.enCours) : on compare à l'heure actuelle (opts.maintenant, 'HH:MM') — pas d'« oubli » tant
  // que la journée n'est pas finie, mais une absence/un retard visibles en direct.
  const maintenantMin = opts.enCours ? enMinutes(opts.maintenant || new Date().toTimeString().slice(0, 5)) : null;

  if (!pointagesJour.length) {
    if (!opts.enCours) return [{ type: 'oubli', message: `Quart prévu ${shift.heureDebut}-${shift.heureFin}, aucun pointage ce jour-là.` }];
    if (maintenantMin > debutPrevuMin + tolerance) {
      return [{ type: 'absence', message: `Pas encore pointé : quart prévu à ${shift.heureDebut} (${maintenantMin - debutPrevuMin} min de retard).` }];
    }
    return [];
  }

  const ecarts = [];
  const heureArriveeMin = enMinutes(pointagesJour[0].heureArrivee);
  if (heureArriveeMin > debutPrevuMin + tolerance) {
    ecarts.push({ type: 'retard', message: `Arrivée à ${pointagesJour[0].heureArrivee}, quart prévu à ${shift.heureDebut} (retard de ${heureArriveeMin - debutPrevuMin} min).` });
  }
  const dernier = pointagesJour[pointagesJour.length - 1];
  if (dernier.heureDepart) {
    const departMin = enMinutes(dernier.heureDepart);
    if (departMin > finPrevueMin + tolerance) {
      ecarts.push({ type: 'depassement', message: `Départ à ${dernier.heureDepart}, quart prévu jusqu'à ${shift.heureFin} (dépassement de ${departMin - finPrevueMin} min).` });
    } else if (departMin < finPrevueMin - tolerance) {
      ecarts.push({ type: 'depart-anticipe', message: `Départ à ${dernier.heureDepart}, quart prévu jusqu'à ${shift.heureFin} (départ ${finPrevueMin - departMin} min plus tôt).` });
    }
  } else if (opts.enCours && maintenantMin > finPrevueMin + tolerance) {
    ecarts.push({ type: 'depassement', message: `Toujours pointé présent, quart prévu jusqu'à ${shift.heureFin} (dépassement de ${maintenantMin - finPrevueMin} min).` });
  }
  return ecarts;
}

/** §retour Betty du 14/09/2026 (Planning point 4) : chevauchement entre UN quart et les
 * indisponibilités récurrentes déclarées par le salarié — même logique de chevauchement d'horaires
 * que shiftPlagesMinutes ci-dessus, jamais un blocage (voir son commentaire, app.js). */
function shiftChevaucheIndisponibilite(shift, indisponibilites) {
  return (indisponibilites || []).some(indispo => {
    if (indispo.weekday !== shift.weekday) return false;
    const s = shiftPlagesMinutes(shift);
    const [ih, im] = indispo.heureDebut.split(':').map(Number);
    const [fh, fm] = indispo.heureFin.split(':').map(Number);
    const indispoDebut = ih * 60 + im, indispoFin = fh * 60 + fm;
    return s.debut < indispoFin && s.fin > indispoDebut;
  });
}

// ---------------------------------------------------------------------------
// Coût du planning en direct (§retour Betty du 14/09/2026, Planning point 2)
// ---------------------------------------------------------------------------

/** Taux horaire approximatif — même conversion que le standard 35h (151,67 = 35 × 52 / 12), même
 * esprit d'approximation assumée que le reste des calculs dérivés de salaireBrutMensuel (IJ, coût
 * employeur...). Masqué en amont par l'appelant si settings.masseSalarialeActivee est désactivé. */
function calculerTauxHoraireEmploye(employee) {
  if (!employee || !employee.salaireBrutMensuel) return 0;
  return round2(employee.salaireBrutMensuel / 151.67);
}

function calculerCoutShifts(shifts, employees) {
  return round2(shifts.reduce((sum, s) => {
    const employee = employees.find(e => e.id === s.employeeId);
    if (!employee) return sum;
    return sum + computeShiftHeures(s) * calculerTauxHoraireEmploye(employee);
  }, 0));
}

/** Coût employeur complet (§retour Betty du 14/09/2026, Rémunération point 5) : brut + charges
 * patronales estimées (settings.tauxChargesPatronalesEstime, voir DEFAULT_SETTINGS pour la réserve
 * sur ce taux). */
function calculerCoutEmployeurComplet(salaireBrutMensuel, tauxChargesPatronalesEstime) {
  if (!salaireBrutMensuel) return 0;
  return round2(salaireBrutMensuel * (1 + (tauxChargesPatronalesEstime || 0)));
}

// ---------------------------------------------------------------------------
// Échange de créneaux entre salariés (§retour Betty du 14/09/2026, Planning point 3) : un salarié
// propose l'un de ses quarts, un collègue le prend, le manager valide (ou refuse) — jamais de
// réaffectation effective avant cette validation.
// ---------------------------------------------------------------------------

function makeEmptyShiftSwapRequest() {
  return { id: null, shiftId: null, employeeId: null, destinataireId: null, statut: 'proposé', dateCreation: null, dateTraitement: null };
}

// ---------------------------------------------------------------------------
// Modèles de semaine (§retour Betty du 14/09/2026, Planning point 5) : snapshot des quarts
// existants, réappliqué en un clic plutôt que resaisi chaque semaine.
// ---------------------------------------------------------------------------

function makeEmptyWeekTemplate() {
  return { id: null, nom: '', shifts: [], dateCreation: null };
}

/** §retour Betty du 14/09/2026 (Module RH point 1, "modèles de documents avec fusion automatique") :
 * `corps` est un texte libre (pas de mise en forme riche en v1, volontairement — voir la même
 * décision pour l'attestation de salaire) contenant des espaces réservés "{{champ}}", remplis à la
 * génération (voir fusionnerModeleDocument) avec les données réelles du salarié/de l'entreprise.
 * Jamais de calcul ni de logique dans le modèle lui-même : un simple remplacement texte. */
/** §retour Betty du 19/09/2026 (point 2, "l'attestation employeur et le certificat de travail...
 * livrés comme modèles de base, modifiables, avec un bouton pour revenir au texte d'origine") :
 * `cle`/`corpsOrigine` réservés aux 2 modèles système livrés par défaut (voir
 * ensureDocumentTemplatesAttestationCertificatBackfilled) — `cle` (jamais affichée, sert
 * uniquement à les retrouver de façon stable même renommés) et `corpsOrigine` (texte de départ,
 * jamais réécrit une fois posé, même si `corps` est ensuite modifié) restent `null` pour tout
 * modèle créé normalement par le client. */
function makeEmptyDocumentTemplate() {
  return { id: null, nom: '', corps: '', cle: null, corpsOrigine: null, dateCreation: null, dateModification: null };
}

/** Liste des champs de fusion disponibles, dans l'ordre où on veut les proposer à la saisie — sert à
 * la fois de référence affichée au RH (voir renderModeleDocumentEditor, app.js) et de source de
 * vérité pour fusionnerModeleDocument ci-dessous : ajouter un champ ne se fait qu'à CET endroit. */
const CHAMPS_FUSION_MODELE = [
  { champ: 'civilite', label: 'Civilité' }, { champ: 'prenom', label: 'Prénom' }, { champ: 'nom', label: 'Nom' },
  { champ: 'matricule', label: 'Matricule' }, { champ: 'poste', label: 'Poste' }, { champ: 'service', label: 'Service' },
  { champ: 'typeContrat', label: 'Type de contrat' }, { champ: 'dateEmbauche', label: 'Date d\'embauche' },
  { champ: 'dateNaissance', label: 'Date de naissance' }, { champ: 'lieuNaissance', label: 'Lieu de naissance' },
  { champ: 'nationalite', label: 'Nationalité' }, { champ: 'numeroSecu', label: 'N° de sécurité sociale' },
  { champ: 'adresseComplete', label: 'Adresse complète' }, { champ: 'email', label: 'Email' }, { champ: 'telephone', label: 'Téléphone' },
  { champ: 'salaireBrutMensuel', label: 'Salaire brut mensuel' }, { champ: 'conventionCollective', label: 'Convention collective' },
  { champ: 'raisonSociale', label: "Raison sociale de l'entreprise" }, { champ: 'siret', label: 'SIRET' },
  { champ: 'adresseEntreprise', label: "Adresse de l'entreprise" }, { champ: 'dateAujourdhui', label: "Date d'aujourd'hui" },
  // §retour Betty du 19/09/2026 (point 2) : manquants pour couvrir le texte de l'attestation
  // employeur/du certificat de travail, jusqu'ici écrit en dur (voir openAttestationEmployeurModal/
  // openCertificatTravailModal, app.js). posteAccorde (accord de genre via getPosteAccorde, distinct
  // de `poste` ci-dessus qui reste la forme neutre brute) préserve ce que faisaient déjà ces deux
  // documents avant de passer par ce système générique — jamais une régression silencieuse.
  { champ: 'tempsTravail', label: 'Temps de travail' }, { champ: 'dateDepart', label: 'Date de départ' },
  { champ: 'posteAccorde', label: 'Poste (accordé au sexe du salarié)' },
  // §retour Betty du 22/09/2026 (point 3.1, "bibliothèque de clauses") : propres à UN CONTRAT (voir
  // construireValeursFusionContrat) — absents des documents RH classiques ci-dessus (attestation,
  // certificat), qui ne portent que sur l'employé, jamais sur un contrat précis.
  { champ: 'dateDebutContrat', label: 'Date de début du contrat' }, { champ: 'dateFinContrat', label: 'Date de fin du contrat' },
  { champ: 'motifRecours', label: 'Motif de recours (CDD/intérim)' }, { champ: 'classification', label: 'Classification' },
  { champ: 'statutCadre', label: 'Statut (cadre/non-cadre)' }, { champ: 'etablissement', label: 'Établissement' },
  { champ: 'partVariable', label: 'Part variable' }, { champ: 'avantagesNature', label: 'Avantages en nature' },
  { champ: 'commentaireContrat', label: 'Commentaire du contrat' }
];

/** Construit le dictionnaire champ→valeur pour UN salarié donné (jamais de calcul métier ici, que du
 * formatage d'affichage). formatCurrencyFR/personNameHtml vivent côté app.js (montants/mise en
 * forme du nom), mais formatDate est bien ici (data.js) — les dates sont donc déjà formatées à la
 * française (JJ/MM/AAAA), jamais la valeur ISO brute dans un document destiné à être lu. Un champ
 * date absent reste une chaîne vide (jamais le "—" que renvoie formatDate pour une date manquante :
 * ce serait pire qu'un simple blanc dans un document officiel). salaireBrutMensuel vide
 * volontairement si le suivi de la masse salariale est désactivé (settings.masseSalarialeActivee)
 * — même garde que l'attestation de salaire. */
/** Le salaire n'entre dans un document fusionné que si l'utilisateur qui le génère a le droit de le voir
 * (VOIR_INFOS_FINANCIERES) ou s'il s'agit de sa propre fiche — sans cela, un RH sans ce droit imprimait
 * {{salaireBrutMensuel}} (audit du 09/10/2026). Hors session (tests/outils), aucune restriction. */
function salaireAutoriseDansDocument(employee) {
  const user = typeof DB !== 'undefined' && DB._currentEmployeeId ? DB.getEmployeeById(DB._currentEmployeeId) : null;
  if (!user) return true;
  return user.id === employee.id || hasPermission(user, PERMISSIONS.VOIR_INFOS_FINANCIERES);
}

function construireValeursFusionModele(employee, company) {
  const adresse = employee.adresse || {};
  const profile = company || {};
  const settings = (company && company.settings) || {};
  return {
    // §retour Betty du 18/09/2026 (point 5) : jamais la valeur brute d'employee.civilite (qui peut
    // valoir 'ne_pas_accorder', un mot-clé interne, pas un mot à imprimer) — toujours la civilité
    // réellement AFFICHABLE (vide si "ne pas accorder", déduite du sexe à défaut d'un choix explicite).
    civilite: getCiviliteAffichee(employee), prenom: employee.prenom || '', nom: employee.nom || '',
    matricule: employee.matricule || '', poste: employee.poste || '', service: employee.service || '',
    typeContrat: employee.typeContrat || '', dateEmbauche: employee.dateEmbauche ? formatDate(employee.dateEmbauche) : '',
    dateNaissance: employee.dateNaissance ? formatDate(employee.dateNaissance) : '', lieuNaissance: employee.lieuNaissance || '',
    nationalite: employee.nationalite || '', numeroSecu: employee.numeroSecu || '',
    adresseComplete: [adresse.rue, adresse.codePostal, adresse.ville].filter(Boolean).join(', '),
    email: employee.email || '', telephone: employee.telephone || '',
    salaireBrutMensuel: settings.masseSalarialeActivee && salaireAutoriseDansDocument(employee) ? (employee.salaireBrutMensuel || '') : '',
    conventionCollective: employee.conventionCollective || '',
    raisonSociale: profile.raisonSociale || '', siret: profile.siret || '',
    adresseEntreprise: profile.adresse || '',
    dateAujourdhui: formatDate(toISODate(new Date())),
    tempsTravail: employee.tempsTravail || '', dateDepart: employee.dateDepart ? formatDate(employee.dateDepart) : '',
    posteAccorde: getPosteAccorde(employee, settings) || ''
  };
}

/** §retour Betty du 22/09/2026 (point 3.1) : surcouche de construireValeursFusionModele avec les
 * champs propres à UN CONTRAT donné (jamais les champs à plat de l'employé, qui ne reflètent que le
 * contrat COURANT — un projet de contrat en cours de rédaction, avant même sa création, doit
 * fusionner ses propres valeurs de formulaire, pas celles déjà enregistrées ailleurs). Utilisée par
 * openGenererProjetContratModal (app.js) pour fusionner les clauses de clauseContratRepository. */
function construireValeursFusionContrat(employee, contrat, company) {
  const base = construireValeursFusionModele(employee, company);
  const settings = (company && company.settings) || {};
  const c = contrat || {};
  return Object.assign({}, base, {
    poste: c.poste || base.poste,
    typeContrat: c.typeContrat || base.typeContrat,
    tempsTravail: c.tempsTravail || base.tempsTravail,
    salaireBrutMensuel: settings.masseSalarialeActivee && salaireAutoriseDansDocument(employee) ? (c.salaireBrutMensuel || '') : '',
    dateDebutContrat: c.dateDebut ? formatDate(c.dateDebut) : '',
    dateFinContrat: c.dateFin ? formatDate(c.dateFin) : '',
    motifRecours: c.motifRecours || '',
    classification: c.classification || '',
    statutCadre: (employee ? getStatutCadreEffectif(employee, settings.categoriesSalarie) : Boolean(c.statutCadre)) ? 'cadre' : 'non-cadre',
    etablissement: (((company && company.etablissements) || []).find(et => et.id === c.etablissementId) || {}).nom || '',
    nombreMoisSalaire: settings.masseSalarialeActivee && salaireAutoriseDansDocument(employee) ? (c.nombreMoisSalaire || '') : '',
    // §retour Betty du 23/09/2026 : primesRecurrentes/avantagesNature (listes) n'avaient jusqu'ici
    // AUCUNE traduction texte pour un document fusionné — saisies, jamais visibles nulle part une
    // fois enregistrées (ni dans l'aperçu du projet de contrat, ni dans un document généré). Une
    // ligne par élément, montant formaté, jamais une valeur "0 €" pour un élément incomplet.
    primesRecurrentes: (c.primesRecurrentes || []).filter(p => p.libelle)
      .map(p => `${p.libelle}${p.montant ? ` : ${formatCurrencyFR(p.montant)}` : ''}${p.periodicite ? ` (${p.periodicite})` : ''}`).join(' ; '),
    partVariable: c.partVariable || '',
    avantagesNature: (Array.isArray(c.avantagesNature) ? c.avantagesNature : []).filter(a => a.nature)
      .map(a => `${a.nature}${a.valeur ? ` : ${formatCurrencyFR(a.valeur)}` : ''}`).join(' ; '),
    commentaireContrat: c.commentaire || ''
  });
}

/** Remplacement texte pur "{{champ}}" → valeur — jamais d'échappement HTML ici (voir
 * renderGenererDocumentModal, app.js, qui applique escapeHtml à chaque valeur AVANT de rappeler
 * cette fonction, pour ne jamais laisser un champ salarié injecter du HTML dans le document généré).
 * Un champ inconnu ou vide devient une chaîne vide plutôt que de laisser "{{...}}" brut dans le
 * document final — jamais un placeholder oublié visible par un salarié. */
function fusionnerModeleDocument(corps, valeurs) {
  return (corps || '').replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, champ) => {
    const valeur = valeurs[champ];
    return valeur === undefined || valeur === null ? '' : String(valeur);
  });
}

/** §retour Betty du 19/09/2026 (point 2, "l'attestation employeur et le certificat de travail...
 * livrés comme modèles de base") : les 2 modèles système livrés par défaut. `cle` les distingue de
 * façon stable (jamais par `nom`, que le client peut renommer) — voir
 * ensureDocumentTemplatesAttestationCertificatBackfilled ci-dessous, appelée pour une entreprise
 * déjà existante. `corpsOrigine` = `corps` au moment du seed, jamais réécrit ensuite : permet
 * "Revenir au texte d'origine" (openModeleDocumentModal, app.js) même après plusieurs modifications
 * du client. Texte identique à ce qui était jusqu'ici écrit en dur dans
 * openAttestationEmployeurModal/openCertificatTravailModal (app.js) — cette migration ne change
 * rien à ce qui s'imprime tant que personne n'a encore modifié le modèle. */
function seedDocumentTemplatesDefaut() {
  const attestationEmployeurCorps = `Je soussigné(e), représentant de la société {{raisonSociale}} (SIRET {{siret}}), atteste que {{civilite}} {{prenom}} {{nom}}, né(e) le {{dateNaissance}}, est employé(e) au sein de notre entreprise depuis le {{dateEmbauche}}, en qualité de {{posteAccorde}}, sous contrat {{typeContrat}}, à {{tempsTravail}}.

Cette attestation est délivrée à la demande de l'intéressé(e) pour servir et valoir ce que de droit.`;
  const certificatTravailCorps = `Je soussigné(e), représentant de la société {{raisonSociale}} (SIRET {{siret}}), certifie que {{civilite}} {{prenom}} {{nom}} a été employé(e) au sein de notre entreprise du {{dateEmbauche}} au {{dateDepart}}, en qualité de {{posteAccorde}} au sein du service {{service}}.

Le salarié est libre de tout engagement à l'issue de cette période.`;
  const now = new Date().toISOString();
  return [
    { id: generateId('modele'), nom: 'Attestation employeur', corps: attestationEmployeurCorps, cle: 'attestation_employeur', corpsOrigine: attestationEmployeurCorps, dateCreation: now, dateModification: now },
    { id: generateId('modele'), nom: 'Certificat de travail', corps: certificatTravailCorps, cle: 'certificat_travail', corpsOrigine: certificatTravailCorps, dateCreation: now, dateModification: now }
  ];
}

/** §retour Betty du 22/09/2026 (point 3.1, "une bibliothèque de clauses réutilisables plutôt que
 * réécrire à chaque contrat") : même mécanique de fusion que les modèles de document ci-dessus
 * ({{champ}}, voir fusionnerModeleDocument/construireValeursFusionContrat) — chaque clause reste un
 * texte de DÉPART, à adapter au cas par cas, jamais une clause juridiquement prête à l'emploi telle
 * quelle (voir l'avertissement affiché à la génération, openGenererProjetContratModal, app.js). */
function makeEmptyClauseContrat() {
  return { id: null, nom: '', corps: '', dateCreation: null, dateModification: null };
}

function seedClausesContratDefaut() {
  const now = new Date().toISOString();
  return [
    {
      id: generateId('clause'), nom: 'Non-concurrence',
      corps: `À l'issue du présent contrat, quelle qu'en soit la cause, {{prenom}} {{nom}} s'interdit d'exercer, directement ou indirectement, pour son compte ou celui d'un tiers, une activité concurrente de celle de {{raisonSociale}}, dans un rayon de [à compléter] autour de [à compléter], pendant une durée de [à compléter] à compter de la cessation effective du contrat. En contrepartie de cette interdiction, le salarié percevra une indemnité mensuelle de [à compléter], versée pendant toute la durée de l'interdiction.`
    },
    {
      id: generateId('clause'), nom: 'Confidentialité',
      corps: `{{prenom}} {{nom}} s'engage à conserver la plus stricte confidentialité sur l'ensemble des informations, documents et procédés dont il/elle pourrait avoir connaissance dans l'exercice de ses fonctions de {{poste}} au sein de {{raisonSociale}}, tant pendant l'exécution du présent contrat qu'après sa cessation, quelle qu'en soit la cause.`
    },
    {
      id: generateId('clause'), nom: 'Mobilité géographique',
      corps: `Compte tenu de la nature de ses fonctions, {{prenom}} {{nom}} pourra être amené(e) à exercer son activité sur tout autre site de {{raisonSociale}} situé dans [à compléter, ex. la même zone géographique/le même département]. Un délai de prévenance de [à compléter] sera respecté avant toute mise en œuvre de cette clause.`
    },
    {
      id: generateId('clause'), nom: 'Propriété intellectuelle',
      corps: `Toute création, invention, méthode ou œuvre réalisée par {{prenom}} {{nom}} dans l'exercice de ses fonctions de {{poste}} au sein de {{raisonSociale}} sera la propriété exclusive de l'entreprise, dans les conditions prévues par le Code de la propriété intellectuelle et, le cas échéant, la convention collective applicable.`
    }
  ].map(c => Object.assign(makeEmptyClauseContrat(), c, { dateCreation: now, dateModification: now }));
}

/** Durée effective d'un quart en heures décimales : (fin − début) − pause. Toutes les valeurs sont
 * déjà validées HH:MM à la saisie (submitShiftForm, app.js) — pas de garde supplémentaire ici. */
function computeShiftHeures(shift) {
  const [dh, dm] = shift.heureDebut.split(':').map(Number);
  const [fh, fm] = shift.heureFin.split(':').map(Number);
  const debut = dh * 60 + dm;
  let fin = fh * 60 + fm;
  // §correctif audit du 16/09/2026 : un quart de nuit à cheval sur deux jours (ex. 22:00-06:00) a
  // une heure de fin plus PETITE que l'heure de début en minutes brutes — sans ce report sur le
  // jour suivant, Math.max(0, ...) ramenait sa durée à 0, le rendant invisible du coût du planning
  // (calculerCoutShifts) et des contrôles légaux (durée max quotidienne/hebdomadaire). Strictement
  // `<` (jamais `<=`) : début === fin reste le garde-fou "durée nulle" déjà établi (voir
  // planning-postes-10-09.test.js), pas un quart de 24h.
  if (fin < debut) fin += 24 * 60;
  const minutes = Math.max(0, fin - debut - (shift.pauseMinutes || 0));
  return round2(minutes / 60);
}

/** §retour Betty du 10/09/2026 ("il y a plus de planning là, tu fais juste un planning comme ça sans
 * les salariés qu'il y a sur la photo") : une entreprise réelle déjà existante n'a jamais eu le
 * moindre quart, la grille (regroupée par service) n'affichait alors que des cases vides. Sème
 * quelques quarts d'exemple avec les VRAIS salariés de l'entreprise (jamais les noms fictifs de la
 * référence envoyée) — à modifier ou supprimer librement ensuite, juste de quoi voir l'écran peuplé
 * au premier coup d'œil plutôt que vide. Idempotent via `exampleShiftsSeeded` : ne s'applique qu'une
 * seule fois, jamais ré-appliqué même si tous les quarts d'exemple sont supprimés ensuite
 * (contrairement à `company.shifts.length > 0`, qui aurait resemé après une suppression complète). */
function seedExampleShifts(company) {
  if (company.exampleShiftsSeeded) return false;
  company.exampleShiftsSeeded = true;
  if ((company.shifts || []).length > 0) return true;
  const employees = (company.employees || []).filter(e => !e.archive);
  if (employees.length === 0) return true;

  const fullDays = ['Lun', 'Mar', 'Ven', 'Sam', 'Dim'];
  const partialDays = ['Mer', 'Jeu'];
  const plan = [
    { heureDebut: '09:00', heureFin: '16:00', days: fullDays },
    { heureDebut: '16:00', heureFin: '23:00', days: fullDays },
    { heureDebut: '09:00', heureFin: '16:00', days: partialDays },
    { heureDebut: '16:00', heureFin: '23:00', days: partialDays }
  ];
  const shifts = [];
  employees.slice(0, 8).forEach((employee, i) => {
    const { heureDebut, heureFin, days } = plan[i % plan.length];
    days.forEach(weekday => shifts.push({ id: generateId('shift'), employeeId: employee.id, weekday, heureDebut, heureFin, pauseMinutes: 30 }));
  });
  company.shifts = shifts;
  return true;
}

// ---------------------------------------------------------------------------
// Pointeuse QR (§demande Betty du 11/09/2026) — un salarié pointe son arrivée puis son départ en
// scannant, depuis l'app (caméra du téléphone, voir openPointageScanModal/jsqr.js), un QR FIXE
// affiché à l'accueil de SON établissement. Décisions prises avec Betty avant de commencer :
//   - QR fixe (imprimable), un seul par établissement — pas de rotation automatique (plus simple à
//     déployer ; à durcir plus tard si le détournement devient un vrai problème).
//   - Arrivée ET départ (calcul des heures réellement travaillées), pas juste une présence binaire.
//   - Aucun jugement de retard affiché — seulement "présent, pointé à HH:MM".
// ---------------------------------------------------------------------------

function makeEmptyPointage() {
  return { id: null, employeeId: null, etablissementId: null, date: '', heureArrivee: null, heureDepart: null, regularisation: null };
}

/** Durée travaillée d'UN pointage fermé (arrivée + départ), en minutes — 0 si encore ouvert (pas de
 * départ) ou incohérent. Plusieurs pointages fermés le même jour (ex. pause déjeuner : sortie puis
 * retour) s'additionnent simplement à l'appelant, aucune fusion nécessaire ici. */
function computeDureeTravailleeMinutes(pointage) {
  if (!pointage.heureArrivee || !pointage.heureDepart) return 0;
  const [ah, am] = pointage.heureArrivee.split(':').map(Number);
  const [dh, dm] = pointage.heureDepart.split(':').map(Number);
  const arrivee = ah * 60 + am;
  let depart = dh * 60 + dm;
  // §retour Betty du 22/09/2026 (revue de bugs, "tour de l'application") : même correctif que
  // computeShiftHeures (§correctif audit du 16/09/2026, ci-dessus) — jamais reporté ici. Un pointage
  // à cheval sur minuit (ex. arrivée 22:00, départ 06:00 le lendemain, saisi via régularisation
  // manuelle) donnait une durée de 0 minute sans ce report, faussant le rapport mensuel et la
  // comparaison Prévu/Réalisé (planifieMinutes, lui, passe déjà par computeShiftHeures, donc correct
  // — seul le RÉALISÉ, calculé ici, restait à 0, faisant croire à une absence totale).
  if (depart < arrivee) depart += 24 * 60;
  return Math.max(0, depart - arrivee);
}

/** Cœur de la journalisation d'audit, partagé par DB.logAudit() (entreprise courante de la
 * session) et toute action qui cible une entreprise précise sans que ce soit "l'entreprise
 * courante" — ex. les actions BERTOLIS (§9.6), qui n'ont pas de notion d'entreprise courante. */
/** §retour Betty du 28/09/2026 ("si on clique plusieurs fois, l'historique s'incrémente de trop...
 * incrémenter une fois par ligne et par jour, le jour suivant ça réincrémente") : logAudit()
 * s'appelle sans garde-fou depuis ~50 endroits (chaque updateEmployee, même pour corriger une
 * coquille, journalise une nouvelle ligne "Modification · Salarié") — répéter la même action sur la
 * même cible plusieurs fois dans la même journée noyait le reste de l'historique sous des lignes
 * quasi identiques (aggravé par la limite d'affichage de 8 lignes sur la fiche salarié, voir
 * getEmployeeActivityHistory). Cherche une entrée AUJOURD'HUI avec le même (action, entite, cible) et
 * la RAFRAÎCHIT en place (date + détails + auteur les plus récents) plutôt que d'en empiler une
 * nouvelle ; une occurrence la veille (ou sur une cible différente) reste une ligne distincte. */
function appendAuditLogEntry(company, action, entite, cible, details, auteur) {
  const list = company.auditLog || [];
  const now = new Date();
  const today = toISODate(now);
  const dejaAujourdhui = list.slice().reverse().find(e =>
    e.action === action && e.entite === entite && (e.cible || '') === (cible || '') && toISODate(new Date(e.date)) === today);
  if (dejaAujourdhui) {
    dejaAujourdhui.date = now.toISOString();
    dejaAujourdhui.details = details || '';
    dejaAujourdhui.auteur = auteur || '';
    return dejaAujourdhui;
  }
  const entry = {
    id: generateId('log'),
    date: now.toISOString(),
    action, entite,
    cible: cible || '',
    details: details || '',
    // §refonte "historique d'activité par fiche" du 01/09/2026 : capturé une seule fois ici plutôt
    // que dans chacun des ~50 appels à logAudit — 0044_audit_log_auteur.sql ajoute la colonne
    // correspondante côté Supabase (nullable : les entrées déjà en base restent lisibles).
    auteur: auteur || ''
  };
  list.push(entry);
  company.auditLog = list.length > 2000 ? list.slice(list.length - 2000) : list;
  return entry;
}

/** §retour QA du 26/08/2026 (point 2.6) : catalogues utilisés par la file de re-tentative
 * (DB._pendingSync/_pushInBackground plus bas) pour savoir COMMENT rejouer une écriture échouée.
 * Trois familles, jamais interchangeables :
 *
 * - FULL_RESYNC_TABLES : la liste locale ENTIÈRE est repoussée telle quelle via syncTable (upsert
 *   + balayage de suppression, voir supabase-client.js) — sûr à rejouer sans se souvenir de quoi
 *   avait précisément échoué, PARCE QUE ces tables sont déjà conçues pour un accès en lecture ET
 *   écriture identique pour tout le monde (voir le commentaire au-dessus d'insertRows dans
 *   supabase-client.js).
 * - ID_CLASSIFIED_TABLES : insertion et mise à jour restent VOLONTAIREMENT séparées, jamais un
 *   simple resync intégral — leurs policies RLS d'insertion et de mise à jour diffèrent selon le
 *   rôle (ex. un salarié met à jour sa propre fiche mais ne peut pas en CRÉER une). Un upsert
 *   unique exigerait de satisfaire les deux policies à la fois et échouerait pour exactement le
 *   rôle qui devrait pouvoir agir. On retient donc QUELS identifiants attendaient une insertion vs
 *   une mise à jour, jamais une copie figée de leur contenu — à la nouvelle tentative, on relit
 *   l'état ACTUEL du cache local pour ces identifiants, jamais une donnée périmée qui écraserait une
 *   modification plus récente faite entre-temps.
 * - INSERT_ONLY_TABLES : création unique, jamais mise à jour par ce mécanisme (idées, tickets,
 *   création d'un entretien — leurs mises à jour éventuelles passent par SINGLE_OBJECT_UPDATE_TABLES
 *   ci-dessous). Un doublon éventuel à la nouvelle tentative (la ligne a en fait déjà été créée) est
 *   traité comme un succès (23505, contrainte d'unicité sur l'id), jamais comme un échec permanent.
 */
const FULL_RESYNC_TABLES = {
  etablissements: { getRows: c => c.etablissements, push: (rows, cid) => window.SupabaseSync.pushEtablissements(rows, cid) },
  services: { getRows: c => c.services, push: (rows, cid) => window.SupabaseSync.pushServices(rows, cid) },
  leave_types: { getRows: c => c.leaveTypes, push: (rows, cid) => window.SupabaseSync.pushLeaveTypes(rows, cid) },
  documents: { getRows: c => c.documents, push: (rows, cid) => window.SupabaseSync.pushDocuments(rows, cid) },
  drafts: { getRows: c => c.brouillons, push: (rows, cid) => window.SupabaseSync.pushDrafts(rows, cid) },
  notifications: { getRows: c => c.notifications, push: (rows, cid) => window.SupabaseSync.pushNotifications(rows, cid) }
};

const ID_CLASSIFIED_TABLES = {
  employees: { getRows: c => c.employees, push: (added, modified, cid) => window.SupabaseSync.pushEmployees({ added, modified }, cid) },
  leave_requests: { getRows: c => c.leaveRequests, push: (added, modified, cid) => window.SupabaseSync.pushLeaveRequests({ added, modified }, cid) },
  telework_requests: { getRows: c => c.teleworkRequests, push: (added, modified, cid) => window.SupabaseSync.pushTeleworkRequests({ added, modified }, cid) },
  expenses: { getRows: c => c.expenses, push: (added, modified, cid) => window.SupabaseSync.pushExpenses({ added, modified }, cid) }
};

const INSERT_ONLY_TABLES = {
  support_tickets: { getRows: c => c.supportTickets, push: (rows, cid) => window.SupabaseSync.pushSupportTickets(rows, cid) },
  idees: { getRows: c => c.idees, push: (rows, cid) => window.SupabaseSync.pushIdees(rows, cid) },
  entretiens: { getRows: c => c.entretiens, push: (rows, cid) => window.SupabaseSync.pushEntretiens(rows, cid) },
  formations: { getRows: c => c.formations, push: (rows, cid) => window.SupabaseSync.pushFormations(rows, cid) }
};

/** Mises à jour d'objet unique déjà idempotentes par construction (un .update() par id ne fait
 * jamais que reposer les mêmes valeurs) — pas de séparation insert/update à gérer ici. */
const SINGLE_OBJECT_UPDATE_TABLES = {
  entretiens: { getRows: c => c.entretiens, push: (obj, cid) => window.SupabaseSync.updateEntretien(obj, cid) },
  formations: { getRows: c => c.formations, push: (obj, cid) => window.SupabaseSync.updateFormation(obj, cid) }
};

/** Erreur PostgREST/Postgres pour une violation de contrainte d'unicité (id déjà présent) — signe
 * qu'une insertion a en réalité déjà réussi lors d'une tentative précédente dont la réponse s'est
 * perdue (coupure réseau après écriture serveur mais avant réception de la confirmation) : jamais
 * une vraie erreur du point de vue de l'utilisateur, jamais une raison de réessayer indéfiniment. */
function isDuplicateKeyError(err) {
  return Boolean(err && err.code === '23505');
}

/** §retour Betty du 11/09/2026 (point 1, étape 1 : "plafond de taille bas") : ROOT_KEY (le blob
 * "companies" — historique de congés/télétravail/frais/documents/tickets par entreprise, de très
 * loin le plus volumineux) déménage de localStorage (quota fixe ~5-10 Mo selon navigateur, déjà
 * mesuré comme dépassé en 1 à 3 ans pour 50-250 salariés) vers IndexedDB (couramment plusieurs
 * centaines de Mo, une fraction de l'espace disque libre) — le geste le moins cher pour éliminer
 * quasiment tout le risque de perte de données QuotaExceededError, SANS toucher à la façon dont le
 * reste de l'app lit les données.
 *
 * Change UNIQUEMENT ce point de persistance : DB._companiesCache (déjà la source lue par TOUT le
 * reste du code, déjà invalidée/reposée à chaque saveCompanies) reste une lecture SYNCHRONE comme
 * avant — seule son alimentation initiale devient asynchrone, un seul `await` au tout premier
 * chargement de la page (voir DB.init()), jamais ensuite. Le réglage fin du VOLUME téléchargé à
 * chaque connexion (fenêtre glissante) est un sujet SÉPARÉ, pas traité ici.
 *
 * Repli intégral sur le comportement d'avant ce correctif si IndexedDB n'est pas disponible
 * (bac à sable Node des tests, navigation privée très restrictive d'un vieux navigateur) : dans ce
 * cas, AUCUN `await` n'est jamais atteint dans les fonctions ci-dessous, donc DB.init()/saveCompanies
 * s'exécutent de bout en bout de façon synchrone exactement comme avant — c'est ce qui permet à
 * toute la suite de tests existante (DB.init() jamais attendu avec `await`) de continuer à
 * fonctionner sans aucune modification. */
const IDB_DB_NAME = 'sevenrh';
const IDB_STORE_NAME = 'kv';
const IDB_VERSION = 1;

function idbAvailable() {
  return typeof indexedDB !== 'undefined' && indexedDB !== null;
}

function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(IDB_DB_NAME, IDB_VERSION);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(IDB_STORE_NAME)) req.result.createObjectStore(IDB_STORE_NAME);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const req = db.transaction(IDB_STORE_NAME, 'readonly').objectStore(IDB_STORE_NAME).get(key);
    req.onsuccess = () => resolve(req.result === undefined ? null : req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbSet(key, value) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
    tx.objectStore(IDB_STORE_NAME).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDelete(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE_NAME, 'readwrite');
    tx.objectStore(IDB_STORE_NAME).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

/** Repli synchrone (IndexedDB indisponible OU pas encore migré) — comportement identique à l'ancien
 * DB.getCompanies() avant ce correctif, jamais modifié. */
function loadRootCompaniesFromLocalStorageSync() {
  const raw = localStorage.getItem(ROOT_KEY);
  if (!raw) return [];
  try {
    return JSON.parse(raw);
  } catch (err) {
    console.error('Données entreprises corrompues dans localStorage, réinitialisation.', err);
    return [];
  }
}

/** Hydratation depuis IndexedDB, avec migration silencieuse et unique d'un éventuel ancien blob
 * localStorage (navigateurs ayant déjà utilisé l'app avant ce correctif) — supprimé de localStorage
 * seulement APRÈS confirmation que la copie IndexedDB a bien été écrite, jamais avant (pour ne
 * jamais perdre les deux copies si l'écriture IndexedDB échoue en cours de route). */
async function loadRootCompaniesFromIdb() {
  try {
    const fromIdb = await idbGet(ROOT_KEY);
    if (fromIdb !== null) return fromIdb;
  } catch (err) {
    console.error('Lecture IndexedDB impossible, repli sur localStorage pour cette session.', err);
    return loadRootCompaniesFromLocalStorageSync();
  }
  const legacy = loadRootCompaniesFromLocalStorageSync();
  if (legacy.length) {
    try {
      await idbSet(ROOT_KEY, legacy);
      localStorage.removeItem(ROOT_KEY);
    } catch (err) {
      console.error('Migration vers IndexedDB impossible, on continue sur localStorage pour cette session.', err);
    }
  }
  return legacy;
}

const DB = {
  /** Initialise le stockage au TOUT PREMIER lancement de ce navigateur (seed de démo) : une
   * entreprise, active par défaut. §correctif retour QA du 27/08/2026 : ne re-sème JAMAIS au-delà de
   * ce tout premier lancement (voir HAS_RUN_BEFORE_KEY) — auparavant, un cache vidé par
   * _purgeLocalCompanyCache() (déconnexion, connexion refusée) OU simplement corrompu sur un
   * appareil ayant déjà servi à un vrai compte retombait sur cette même fausse entreprise de
   * démonstration, comme si c'était un premier lancement. Sans conséquence pour restoreSession()
   * (qui écrase toujours ce cache par les vraies données Supabase si une session existe), mais un
   * vestige inutile et potentiellement déroutant sur un poste RH partagé entre deux connexions. */
  async init() {
    this._loadPendingSync();
    // §retour Betty du 11/09/2026 (point 1, étape 1) : SEUL point de tout le cycle de vie de l'app
    // où l'hydratation de _companiesCache est asynchrone (voir idbAvailable() ci-dessus) — dès la
    // ligne suivante franchie, getCompanies() reste synchrone comme avant pour tout le reste du
    // code. Si IndexedDB n'est pas disponible, cette ligne n'atteint jamais de véritable `await` :
    // init() s'exécute alors de bout en bout de façon synchrone, exactement comme avant ce correctif
    // (voir loadRootCompaniesFromLocalStorageSync).
    this._companiesCache = idbAvailable() ? (await loadRootCompaniesFromIdb()) : loadRootCompaniesFromLocalStorageSync();
    const hasRunBefore = localStorage.getItem(HAS_RUN_BEFORE_KEY) !== null;
    if (!hasRunBefore) localStorage.setItem(HAS_RUN_BEFORE_KEY, '1');
    if (!hasRunBefore && this.getCompanies().length === 0) {
      const company = seedCompany();
      this.saveCompanies([company]);
      localStorage.setItem(CURRENT_COMPANY_KEY, company.id);
    }
    if (localStorage.getItem(CURRENT_COMPANY_KEY) === null) {
      const companies = this.getCompanies();
      if (companies.length) localStorage.setItem(CURRENT_COMPANY_KEY, companies[0].id);
    }
    const companies = this.getCompanies();
    const migratedEtablissements = companies.map(c => migrateCompanyEtablissements(c)).some(Boolean);
    const migratedLeaveCategories = companies.map(c => migrateLeaveTypeCategories(c)).some(Boolean);
    const migratedAbonnements = companies.map(c => migrateCompanyAbonnement(c)).some(Boolean);
    const migratedSaisiParSalarie = companies.map(c => migrateLeaveTypeSaisiParSalarie(c)).some(Boolean);
    const migratedAnciennete = companies.map(c => migrateAncienneteVersAutresAbsences(c)).some(Boolean);
    const migratedDemiJournee = companies.map(c => migrateLeaveTypeAutoriserDemiJournee(c)).some(Boolean);
    const seededExampleShifts = companies.map(c => seedExampleShifts(c)).some(Boolean);
    if (migratedEtablissements || migratedLeaveCategories || migratedAbonnements || migratedSaisiParSalarie || migratedAnciennete || migratedDemiJournee || seededExampleShifts) this.saveCompanies(companies);

    // §correctif audit du 23/08/2026 : cette clé contenait un identifiant BERTOLIS auto-semé avec
    // un mot de passe EN CLAIR, comparé côté client (bertolisLogin ci-dessous) — visible par
    // n'importe qui lisant data.js sur le dépôt public. Retiré activement (pas juste "ne plus
    // re-semer") pour purger aussi les navigateurs qui l'avaient déjà, y compris celui de l'équipe
    // BERTOLIS elle-même. La Console BERTOLIS (§9.6) reste d'ailleurs déconnectée des vraies
    // données Supabase (getAllCompaniesForBertolis lit le cache LOCAL, pas une vraie requête
    // multi-entreprises) — un vestige d'avant la migration, jamais reconnecté ni resécurisé depuis.
    // Tant qu'aucun remplacement par une vraie vérification serveur n'est fait, cet écran reste
    // volontairement inaccessible (aucun admin ne peut plus être créé par ce mécanisme).
    if (localStorage.getItem(BERTOLIS_ADMINS_KEY) !== null) {
      localStorage.removeItem(BERTOLIS_ADMINS_KEY);
    }
  },

  // ---- Administrateur BERTOLIS (§9.6) — hors périmètre entreprise, voir BERTOLIS_ADMINS_KEY ----

  getBertolisAdmins() {
    try { return JSON.parse(localStorage.getItem(BERTOLIS_ADMINS_KEY) || '[]'); }
    catch (err) { return []; }
  },

  bertolisLogin(email, password) {
    const admin = this.getBertolisAdmins().find(a => a.email.toLowerCase() === (email || '').toLowerCase().trim());
    if (!admin || admin.motDePasse !== password) return { success: false, error: 'Email ou mot de passe incorrect.' };
    sessionStorage.setItem(BERTOLIS_SESSION_KEY, JSON.stringify({ adminId: admin.id }));
    return { success: true, admin };
  },

  bertolisLogout() {
    sessionStorage.removeItem(BERTOLIS_SESSION_KEY);
    setBertolisAccessKey('');
  },

  getCurrentBertolisAdmin() {
    let session;
    try { session = JSON.parse(sessionStorage.getItem(BERTOLIS_SESSION_KEY) || 'null'); }
    catch (err) { return null; }
    if (!session) return null;
    return this.getBertolisAdmins().find(a => a.id === session.adminId) || null;
  },

  isBertolisLoggedIn() {
    return this.getCurrentBertolisAdmin() !== null;
  },

  /** §9.6 : l'administrateur BERTOLIS ne doit JAMAIS consulter librement les données RH sensibles
   * des clients — ce résumé n'expose donc que des métadonnées (nom, offre, statut, effectif compté,
   * jamais la liste des salariés ni leurs données). */
  getAllCompaniesForBertolis() {
    return this.getCompanies().map(c => ({
      id: c.id,
      raisonSociale: c.raisonSociale,
      abonnement: c.abonnement || makeEmptyAbonnement(),
      nombreSalaries: c.employees.filter(e => !e.archive).length,
      nombreEtablissements: (c.etablissements || []).length
    }));
  },

  /** Seule action de gestion construite pour l'instant (§36 : activer/suspendre/résilier). Journalisée
   * dans le journal d'audit DE L'ENTREPRISE CONCERNÉE, pas un journal BERTOLIS séparé — pour rester
   * "visible par le client" (§9.6), même si ce n'est pas un accès aux données RH à proprement parler. */
  updateCompanyAbonnementStatut(companyId, statut) {
    const companies = this.getCompanies();
    const company = companies.find(c => c.id === companyId);
    if (!company) return { success: false, error: 'Entreprise introuvable.' };
    company.abonnement = Object.assign({}, company.abonnement, { statut });
    appendAuditLogEntry(company, 'Modification', 'Abonnement',
      `Statut changé en « ${ABONNEMENT_STATUT_LABELS[statut] || statut} »`, 'Par l\'administrateur BERTOLIS');
    this.saveCompanies(companies);
    return { success: true };
  },

  // ---- Multi-entreprise ----

  /**
   * Cache mémoire pour éviter de relire/re-parser tout le blob localStorage à chaque appel — quasiment
   * chaque méthode de DB passe par getCurrentCompany() -> getCompanies(), donc un seul rendu peut déclencher
   * des dizaines d'appels. Mesuré : sans cache, avec ~1200 notifications + 800 demandes de congé accumulées,
   * une seule navigation prenait plus de 3 secondes (tout entier dans le JSON.parse répété du même blob).
   * Invalidé à chaque écriture (saveCompanies) pour ne jamais servir de données périmées dans cette même session.
   */
  _companiesCache: null,

  /** Si le JSON stocké est corrompu (édition manuelle, extension navigateur, bug), on retombe sur une liste vide plutôt que de planter toute l'app dès le premier rendu. */
  getCompanies() {
    if (this._companiesCache) return this._companiesCache;
    const raw = localStorage.getItem(ROOT_KEY);
    if (!raw) return (this._companiesCache = []);
    try {
      return (this._companiesCache = JSON.parse(raw));
    } catch (err) {
      console.error('Données entreprises corrompues dans localStorage, réinitialisation.', err);
      return (this._companiesCache = []);
    }
  },

  /** onSaveError : hook optionnel branché par app.js (ex. showToast) pour prévenir l'utilisateur sans coupler data.js à l'UI. */
  onSaveError: null,

  /** §retour QA du 26/08/2026 (point 2.6) : remplace l'ancien mécanisme (compter les échecs,
   * bloquer beforeunload, espérer qu'une écriture réussie ultérieure "rattrape" la précédente sans
   * jamais vraiment la rejouer — voir l'historique git pour ce commentaire tel qu'il était avant ce
   * correctif). `descriptor` (optionnel — voir _sectionKeyFor plus bas) permet de retenir CE QUI a
   * échoué, pas seulement COMBIEN, et de le rejouer plus tard : au prochain chargement de l'app, à
   * la reconnexion réseau, ou via le bouton "Réessayer" du bandeau (app.js). Le cache local reste
   * la source de vérité dans tous les cas — cette file ne fait que rattraper l'écart avec le
   * serveur, jamais l'inverse. */
  _pushInBackground(promise, descriptor) {
    const sectionKey = descriptor && this._sectionKeyFor(descriptor);
    return promise.then(() => {
      if (descriptor && sectionKey) this._clearPendingSync(descriptor.companyId, sectionKey, descriptor);
      if (this.onSaveSuccess) this.onSaveSuccess();
      return true;
    }).catch(err => {
      console.error('Échec de synchronisation Supabase :', err);
      // Refus de droits (RLS) : la remise en file ne servirait à rien (l'écriture échouera toujours) et bloquerait l'avertissement indéfiniment. On prévient, une fois.
      if (err && err.refusDroits) {
        if (this.onSaveError) this.onSaveError('Modification non enregistrée : vos droits ne permettent pas de la faire sur le serveur. Elle n\'apparaît que dans ce navigateur : rechargez la page pour retrouver l\'état réel, ou demandez à un responsable de la faire.');
        return false;
      }
      if (descriptor && sectionKey) this._markPendingSync(descriptor.companyId, sectionKey, existing => this._mergeDescriptor(existing, descriptor), err);
      // La cause technique est affichée dans le message (elle n'était visible que dans la console) : sans elle, impossible de savoir pourquoi le serveur refuse.
      const cause = err && (err.message || err.code) ? ' Cause technique : ' + String(err.message || err.code).slice(0, 220) + '.' : '';
      if (this.onSaveError) this.onSaveError('Échec de synchronisation en ligne : cette modification n\'est peut-être enregistrée que dans ce navigateur, sans garantie d\'envoi au serveur. Ne fermez pas cette page tant que l\'avertissement en haut de l\'écran n\'a pas disparu.' + cause);
    });
  },

  _loadPendingSync() {
    try {
      const raw = localStorage.getItem(PENDING_SYNC_KEY);
      this._pendingSync = raw ? JSON.parse(raw) : {};
    } catch (err) {
      console.error('File de re-tentative corrompue dans localStorage, réinitialisation.', err);
      this._pendingSync = {};
    }
  },

  _savePendingSync() {
    try {
      localStorage.setItem(PENDING_SYNC_KEY, JSON.stringify(this._pendingSync || {}));
    } catch (err) {
      // Volontairement un simple log : cette file est conçue pour rester petite (voir le
      // commentaire sur PENDING_SYNC_KEY) — un échec ici ne doit jamais remonter comme une erreur
      // de sauvegarde à l'utilisateur, l'écriture locale principale a déjà réussi avant cet appel.
      console.error('Échec de l\'enregistrement de la file de re-tentative.', err);
    }
  },

  _sectionKeyFor(descriptor) {
    switch (descriptor.kind) {
      case 'fullResync': return `fullResync:${descriptor.table}`;
      case 'idClassified': return `idClassified:${descriptor.table}`;
      case 'insertOnly': return `insertOnly:${descriptor.table}`;
      case 'singleUpdate': return `singleUpdate:${descriptor.table}:${descriptor.id}`;
      case 'delete': return `delete:${descriptor.table}:${descriptor.id}`;
      case 'blob': return `blob:${descriptor.blob}`;
      case 'auditLogEntry': return `auditLogEntry:${descriptor.entry.id}`;
      default: return null;
    }
  },

  _mergeDescriptor(existing, descriptor) {
    switch (descriptor.kind) {
      case 'idClassified': {
        const insertIds = Array.from(new Set([...(existing.insertIds || []), ...(descriptor.insertIds || [])]));
        // Un id déjà connu comme "à insérer" le reste (voir le commentaire du catalogue plus haut
        // dans ce fichier) — ne jamais le redescendre en "à mettre à jour" même si une modification
        // ultérieure l'a aussi marqué modifié : tant qu'il n'a jamais été créé, seule une
        // insertion peut réussir.
        const updateIds = Array.from(new Set([...(existing.updateIds || []), ...(descriptor.updateIds || [])])).filter(id => !insertIds.includes(id));
        return { insertIds, updateIds };
      }
      case 'insertOnly':
        return { insertIds: Array.from(new Set([...(existing.insertIds || []), ...(descriptor.insertIds || [])])) };
      case 'singleUpdate':
      case 'delete':
        return { id: descriptor.id };
      case 'auditLogEntry':
        return { entry: descriptor.entry };
      default:
        return {};
    }
  },

  _markPendingSync(companyId, sectionKey, mergeFn, err) {
    if (!this._pendingSync) this._loadPendingSync();
    const company = this._pendingSync[companyId] || (this._pendingSync[companyId] = {});
    const existing = company[sectionKey] || { firstFailedAt: new Date().toISOString(), attempts: 0 };
    company[sectionKey] = Object.assign(existing, mergeFn(existing), {
      attempts: (existing.attempts || 0) + 1,
      lastAttemptAt: new Date().toISOString(),
      lastError: (err && err.message) || String(err)
    });
    this._savePendingSync();
  },

  /** Avec `descriptor` (idClassified, insertOnly), ne retire de la file que les lignes de CET envoi : plusieurs envois partagent la même clé (par exemple 200 demandes
   * importées une à une), et le succès de l'un ne doit jamais effacer l'échec d'un autre — la ligne échouée ne serait alors jamais renvoyée et disparaîtrait au rechargement. */
  _clearPendingSync(companyId, sectionKey, descriptor) {
    if (!this._pendingSync || !this._pendingSync[companyId]) return;
    const entree = this._pendingSync[companyId][sectionKey];
    if (entree && descriptor && (descriptor.kind === 'idClassified' || descriptor.kind === 'insertOnly')) {
      const faits = new Set([...(descriptor.insertIds || []), ...(descriptor.updateIds || [])]);
      entree.insertIds = (entree.insertIds || []).filter(id => !faits.has(id));
      if (descriptor.kind === 'idClassified') entree.updateIds = (entree.updateIds || []).filter(id => !faits.has(id));
      if ((entree.insertIds || []).length + (entree.updateIds || []).length > 0) { this._savePendingSync(); return; }
    }
    delete this._pendingSync[companyId][sectionKey];
    if (Object.keys(this._pendingSync[companyId]).length === 0) delete this._pendingSync[companyId];
    this._savePendingSync();
  },

  /** Nombre d'écritures distinctes encore en attente pour cette entreprise — lu par
   * renderSyncFailureBanner (app.js), survit à un rechargement de page (contrairement à l'ancien
   * _syncFailureCount, purement en mémoire). */
  getPendingSyncCount(companyId) {
    if (!this._pendingSync) this._loadPendingSync();
    const company = this._pendingSync[companyId];
    return company ? Object.keys(company).length : 0;
  },

  /** §retour Betty du 07/09/2026 : le détail de l'erreur (lastError, déjà stocké par
   * _markPendingSync) n'était visible que dans la console développeur (console.error dans
   * _pushInBackground) — inaccessible à qui ne sait pas l'ouvrir. Exposé ici pour que
   * renderSyncFailureBanner (app.js) puisse l'afficher directement dans l'interface. */
  getPendingSyncDetails(companyId) {
    if (!this._pendingSync) this._loadPendingSync();
    const company = this._pendingSync[companyId];
    if (!company) return [];
    return Object.entries(company).map(([sectionKey, info]) => ({ sectionKey, ...info }));
  },

  /** Rejoue toutes les écritures en attente pour cette entreprise, dans l'ordre (jamais en
   * parallèle : une mise à jour ne doit jamais dépasser une insertion encore en attente pour la
   * MÊME ligne). Appelé au chargement de l'app, à la reconnexion réseau (voir bindGlobalEvents,
   * app.js), et manuellement via le bandeau de synchronisation. */
  async retryPendingSyncNow(companyId) {
    if (!this._pendingSync) this._loadPendingSync();
    const pending = this._pendingSync[companyId];
    if (!pending) return { attempted: 0, resolved: 0 };
    const company = this.getCompanies().find(c => c.id === companyId);
    // Entreprise plus en cache localement (déconnexion/changement de compte entre-temps) : rien à
    // retenter depuis CE cache — la file, elle, reste persistée jusqu'à la prochaine connexion à
    // cette même entreprise sur ce navigateur.
    if (!company) return { attempted: 0, resolved: 0 };

    let attempted = 0, resolved = 0;
    for (const sectionKey of Object.keys(pending)) {
      attempted++;
      const ok = await this._retryPendingSyncSection(company, sectionKey, pending[sectionKey]);
      if (ok) { this._clearPendingSync(company.id, sectionKey); resolved++; }
    }
    if (this.onSaveSuccess) this.onSaveSuccess();
    return { attempted, resolved };
  },

  async _retryPendingSyncSection(company, sectionKey, data) {
    const [kind, ...rest] = sectionKey.split(':');
    try {
      if (kind === 'fullResync') {
        const cfg = FULL_RESYNC_TABLES[rest.join(':')];
        if (cfg) await cfg.push(cfg.getRows(company) || [], company.id);
        return true;
      }
      if (kind === 'idClassified') {
        const cfg = ID_CLASSIFIED_TABLES[rest.join(':')];
        if (cfg) {
          // !r._redacted : le cache local de leave_requests/telework_requests/expenses contient
          // aussi des versions tronquées des demandes d'autrui (calendrier général) — jamais des
          // données à renvoyer comme si c'était la fiche complète (voir saveLeaveRequests).
          const byId = new Map((cfg.getRows(company) || []).filter(r => !r._redacted).map(r => [r.id, r]));
          const added = (data.insertIds || []).map(id => byId.get(id)).filter(Boolean);
          const modified = (data.updateIds || []).map(id => byId.get(id)).filter(Boolean);
          // Les deux ont depuis été supprimées localement (ex. demande annulée avant que la
          // tentative précédente n'ait pu réussir) : rien à envoyer, mais un succès quand même —
          // l'état local et le but recherché (que le serveur reflète ce cache) sont déjà d'accord.
          if (added.length || modified.length) await cfg.push(added, modified, company.id);
        }
        return true;
      }
      if (kind === 'insertOnly') {
        const cfg = INSERT_ONLY_TABLES[rest.join(':')];
        if (cfg) {
          const byId = new Map((cfg.getRows(company) || []).map(r => [r.id, r]));
          const toInsert = (data.insertIds || []).map(id => byId.get(id)).filter(Boolean);
          if (toInsert.length) {
            try { await cfg.push(toInsert, company.id); }
            catch (err) { if (!isDuplicateKeyError(err)) throw err; }
          }
        }
        return true;
      }
      if (kind === 'singleUpdate') {
        const cfg = SINGLE_OBJECT_UPDATE_TABLES[rest[0]];
        if (cfg) {
          const obj = (cfg.getRows(company) || []).find(r => r.id === data.id);
          if (obj) await cfg.push(obj, company.id); // sinon : supprimé localement depuis, rien à mettre à jour.
        }
        return true;
      }
      if (kind === 'delete') {
        await window.SupabaseSync.deleteRow(rest[0], data.id, company.id);
        return true;
      }
      if (kind === 'blob') {
        await this._resyncBlob(company, rest.join(':'));
        return true;
      }
      if (kind === 'auditLogEntry') {
        try { await window.SupabaseSync.pushAuditLogEntry(data.entry, company.id); }
        catch (err) { if (!isDuplicateKeyError(err)) throw err; }
        return true;
      }
      return true; // clé inconnue (catalogue périmé) : ne bloque jamais indéfiniment sur de l'illisible.
    } catch (err) {
      console.error(`retryPendingSyncNow : nouvelle tentative échouée pour "${sectionKey}".`, err);
      this._markPendingSync(company.id, sectionKey, existing => existing, err);
      return false;
    }
  },

  /** Toujours dérivé de l'état ACTUEL de `company`, jamais d'une copie figée au moment de l'échec —
   * une mise à jour de profil/paramètres converge de la même façon quel que soit le nombre de
   * modifications locales intervenues entre l'échec initial et cette nouvelle tentative. */
  async _resyncBlob(company, blobName) {
    if (blobName === 'companyProfile') {
      const { id, raisonSociale, employees, etablissements, services, settings, leaveTypes, leaveRequests,
        teleworkRequests, expenses, documents, schoolHolidays, auditLog, favorites, notifications,
        brouillons, _currentEmployeeId, abonnement, delegationsRecues, supportTickets: _exTickets, entretiens: _exEntretiens, idees: _exIdees, moduleLicenses: _exLicences, formations: _exFormations, ...companyData } = company;
      return window.SupabaseSync.pushCompanyProfile(id, raisonSociale, companyData);
    }
    if (blobName === 'settings') return window.SupabaseSync.pushSettings(company.id, company.settings);
    if (blobName === 'schoolHolidays') return window.SupabaseSync.pushSchoolHolidays(company.id, company.schoolHolidays);
    if (blobName === 'favorites') return window.SupabaseSync.pushFavorites(company.id, company.favorites);
    if (blobName === 'auditLogClear') return window.SupabaseSync.pushClearAuditLog(company.id);
  },

  /** §retour Betty du 11/09/2026 (point 1, étape 1) : reste une fonction SYNCHRONE (jamais de
   * `await` requis chez ses ~30 appelants) — this._companiesCache est toujours reposé en premier,
   * de façon synchrone, donc TOUT le reste de l'app voit la mise à jour immédiatement quel que soit
   * le sort de la persistance sur disque juste en dessous. Si IndexedDB est disponible, l'écriture
   * sur disque se fait en tâche de fond (jamais bloquante) ; sinon, comportement identique à avant
   * ce correctif (écriture localStorage synchrone, même message d'erreur QuotaExceededError). */
  saveCompanies(list) {
    this._companiesCache = list;
    if (idbAvailable()) {
      idbSet(ROOT_KEY, list).catch((err) => {
        console.error('Échec d\'enregistrement IndexedDB, repli sur localStorage.', err);
        this._saveCompaniesToLocalStorageSync(list);
      });
      return;
    }
    this._saveCompaniesToLocalStorageSync(list);
  },

  _saveCompaniesToLocalStorageSync(list) {
    try {
      localStorage.setItem(ROOT_KEY, JSON.stringify(list));
    } catch (err) {
      const message = err && err.name === 'QuotaExceededError'
        ? 'Stockage plein : impossible d\'enregistrer. Supprimez d\'anciens documents/photos puis réessayez.'
        : 'Échec de l\'enregistrement local. Vos dernières modifications n\'ont pas été sauvegardées.';
      if (this.onSaveError) this.onSaveError(message); else console.error(message, err);
    }
  },

  getCurrentCompanyId() {
    return localStorage.getItem(CURRENT_COMPANY_KEY);
  },

  setCurrentCompanyId(id) {
    localStorage.setItem(CURRENT_COMPANY_KEY, id);
  },

  getCurrentCompany() {
    const companies = this.getCompanies();
    return companies.find(c => c.id === this.getCurrentCompanyId()) || companies[0] || null;
  },

  /** Point de passage unique pour toute écriture dans l'entreprise active. */
  saveCurrentCompany(company) {
    const companies = this.getCompanies();
    const index = companies.findIndex(c => c.id === company.id);
    if (index === -1) return;
    companies[index] = company;
    this.saveCompanies(companies);
  },

  getCompanyProfile() {
    const c = this.getCurrentCompany();
    return {
      id: c.id,
      raisonSociale: c.raisonSociale,
      logo: c.logo,
      siret: c.siret,
      tva: c.tva,
      adresse: c.adresse,
      telephone: c.telephone,
      email: c.email,
      conventionCollective: c.conventionCollective
    };
  },

  saveCompanyProfile(profile) {
    const company = this.getCurrentCompany();
    Object.assign(company, profile);
    this.saveCurrentCompany(company);
    this.logAudit('Modification', 'Entreprise', profile.raisonSociale || company.raisonSociale);
    // abonnement est exclu volontairement : depuis la migration 0010, il vit dans sa propre table
    // (subscriptions), jamais dans ce blob — le repousser ici écrirait une copie obsolète que
    // personne ne relit plus, mais mieux vaut ne jamais l'y remettre du tout.
    const { id, raisonSociale, employees, etablissements, services, settings, leaveTypes, leaveRequests,
      teleworkRequests, expenses, documents, schoolHolidays, auditLog, favorites, notifications,
      brouillons, _currentEmployeeId, abonnement, delegationsRecues, supportTickets: _exTickets, entretiens: _exEntretiens, idees: _exIdees, moduleLicenses: _exLicences, formations: _exFormations, ...companyData } = company;
    this._pushInBackground(window.SupabaseSync.pushCompanyProfile(id, raisonSociale, companyData), { kind: 'blob', blob: 'companyProfile', companyId: id });
  },

  // ---- Salariés ----

  /** §retour Betty du 17/09/2026 : reprise unique de l'ancien champ dateDerniereVisiteMedicale (un
   * champ unique, écrasé à chaque visite) vers un vrai historique (employee.visitesMedicales) —
   * même patron que getLeaveTypes() (couleurs des événements familiaux, 16/09/2026) : drapeau posé
   * directement sur `company` (jamais settings/saveEmployees, qui poussent vers Supabase — de
   * nombreux tests appellent employeeRepository.getAll() sans mocker SupabaseSync) et persisté via
   * saveCurrentCompany, réseau-free. Ne s'exécute qu'une fois par entreprise.
   *
   * §retour Betty du 18/09/2026 : cette reprise reste donc PUREMENT locale, y compris son drapeau —
   * c'est voulu, pour un affichage immédiat sans dépendre du réseau ni casser les nombreux tests qui
   * appellent cette fonction sans mocker SupabaseSync. Le vrai envoi vers Supabase (indispensable,
   * ex. pour que notify-request-email reçoive le nom déjà formaté) est traité séparément par
   * ensureNomsPrenomsMigresVersServeur/ensureVisitesMedicalesMigreesVersServeur (appelées à la
   * connexion réelle, voir hydrateCurrentCompanyWithMigrations) — celles-ci ne posent JAMAIS de
   * drapeau de complétude, justement pour ne jamais pouvoir mentir si jamais ce drapeau LOCAL migre
   * par accident vers le serveur (ex. via DB.saveCompanyProfile). Ne pas réutiliser ce drapeau local
   * comme preuve d'une synchronisation serveur. */
  getEmployees() {
    const company = this.getCurrentCompany();
    if (company && !company.visitesMedicalesMigrees) {
      (company.employees || []).forEach(e => {
        if (!e.suiviMedicalType) e.suiviMedicalType = 'simple';
        if (!Array.isArray(e.visitesMedicales)) e.visitesMedicales = [];
        if (e.dateDerniereVisiteMedicale && !e.visitesMedicales.length) {
          const now = new Date().toISOString();
          e.visitesMedicales.push({
            id: generateId('visite'),
            date: e.dateDerniereVisiteMedicale,
            type: 'periodique',
            conclusion: '',
            dateProchaineEcheance: '',
            contreVisite: false,
            amenagements: '',
            commentaire: 'Reprise de l\'ancien champ "Dernière visite médicale" (migration du 17/09/2026), aucune donnée médicale n\'a été reprise.',
            pieceJointe: null,
            dateCreation: now,
            dateModification: now,
            auteurId: null
          });
        }
      });
      company.visitesMedicalesMigrees = true;
      this.saveCurrentCompany(company);
    }
    // §retour Betty du 17/09/2026 ("la mise en forme des noms... plus une reprise unique de
    // l'existant, comme pour les matricules") : même patron de reprise ponctuelle que ci-dessus,
    // sur son propre drapeau (indépendant de visitesMedicalesMigrees) pour ne jamais reformater deux
    // fois un nom déjà corrigé, y compris si l'utilisateur l'avait entre-temps délibérément saisi
    // différemment (cas rare, mais un nom de famille composé pourrait légitimement contenir une
    // minuscule volontaire — la reprise ne s'exécute qu'une fois, jamais à chaque lecture).
    if (company && !company.nomsPrenomsMigres) {
      (company.employees || []).forEach(e => {
        if (e.nom) e.nom = formatNomFamille(e.nom);
        if (e.prenom) e.prenom = formatPrenom(e.prenom);
      });
      company.nomsPrenomsMigres = true;
      this.saveCurrentCompany(company);
    }
    return this.getCurrentCompany().employees.slice();
  },

  /** Ne pousse vers Supabase QUE les salariés réellement ajoutés/modifiés (pas toute la liste
   * visible localement) : le cache d'un manager contient aussi les fiches de son équipe qu'il ne
   * peut que LIRE, pas écrire — un renvoi intégral de la liste violerait la sécurité (RLS) même
   * quand seul SON PROPRE salarié a changé. Voir le plan de migration, limite du cache optimiste. */
  saveEmployees(list) {
    const company = this.getCurrentCompany();
    const previous = company.employees;
    company.employees = list;
    this.saveCurrentCompany(company);
    const added = list.filter(e => !previous.some(p => p.id === e.id));
    const modified = list.filter(e => {
      const old = previous.find(p => p.id === e.id);
      return old && JSON.stringify(old) !== JSON.stringify(e);
    });
    const removedIds = previous.filter(p => !list.some(e => e.id === p.id)).map(p => p.id);
    if (added.length || modified.length) this._pushInBackground(window.SupabaseSync.pushEmployees({ added, modified }, company.id),
      { kind: 'idClassified', table: 'employees', companyId: company.id, insertIds: added.map(e => e.id), updateIds: modified.map(e => e.id) });
    removedIds.forEach(id => this._pushInBackground(window.SupabaseSync.deleteRow('employees', id, company.id),
      { kind: 'delete', table: 'employees', companyId: company.id, id }));
  },

  getEmployeeById(id) {
    return this.getEmployees().find(e => e.id === id) || null;
  },

  async addEmployee(data) {
    const company = this.getCurrentCompany();
    const now = new Date().toISOString();
    const settings = this.getSettings();
    // data.matricule : déjà fourni tel quel par l'import Excel en mode "conserver les matricules du
    // fichier" (voir buildImportPreviewRows/importEmployeesRows, app.js) — sinon attribué par le
    // serveur, jamais recalculé localement (voir assignMatricule ci-dessous).
    const matricule = data.matricule || await assignMatricule(company.id, data.dateEmbauche);
    const employee = Object.assign(makeEmptyEmployee(), data, {
      id: generateId('emp'),
      matricule,
      nom: formatNomFamille(data.nom),
      prenom: formatPrenom(data.prenom),
      dateCreation: now,
      dateModification: now,
      // Copie figée du modèle au moment de l'embauche (voir DEFAULT_SETTINGS.onboardingChecklistTemplate)
      // — data.onboardingChecklist n'est jamais fourni par le formulaire de création, sauf import.
      onboardingChecklist: data.onboardingChecklist || (settings.onboardingChecklistTemplate || []).map(label => ({ label, fait: false, dateFait: '' }))
    });
    // §retour Betty du 22/09/2026 (défaut 1.3) : sans ce contrat n°1, une fiche neuve restait avec
    // contrats: [] jusqu'à la prochaine connexion (voir ensureContratsBackfilled, qui reconstruit
    // depuis les champs à plat) — un court instant où la fiche et l'onglet Contrat auraient déjà pu
    // diverger, exactement le défaut corrigé par ailleurs ici. Créé directement depuis les mêmes
    // champs à plat que le formulaire de création vient de soumettre, jamais depuis un contrat déjà
    // fourni (une création n'en a jamais un).
    if (!employee.contrats || !employee.contrats.length) {
      employee.contrats = [Object.assign(makeEmptyContrat(), {
        id: generateId('contrat'),
        dateDebut: employee.dateEmbauche || '', dateFin: employee.dateFinContrat || '', typeContrat: employee.typeContrat || '',
        tempsTravail: employee.tempsTravail || 'Temps plein', pourcentageActivite: employee.pourcentageActivite != null ? employee.pourcentageActivite : 100,
        horairesHebdo: employee.horairesHebdo != null ? employee.horairesHebdo : 35, forfait: employee.forfait || 'Aucun',
        salaireBrutMensuel: employee.salaireBrutMensuel || 0,
        // §retour Betty du 22/09/2026 (point 3.1) : socle enrichi, mêmes champs à plat que le
        // formulaire de création vient de soumettre.
        poste: employee.poste || '', classification: employee.classification || '', statutCadre: Boolean(employee.statutCadre),
        etablissementId: employee.etablissementId || '', dateFinPeriodeEssai: employee.dateFinPeriodeEssai || '',
        motifRecours: employee.motifRecours || '',
        dateCreation: now
      })];
    }
    // Passe par saveEmployees (pas un push direct sur company.employees) pour que la nouvelle
    // fiche soit bien envoyée à Supabase — un ajout direct au tableau contourne le diff qui
    // détermine quoi synchroniser.
    this.saveEmployees([...company.employees, employee]);
    this.logAudit('Création', 'Salarié', `${employee.prenom} ${employee.nom}`);
    return employee;
  },

  /** `motifSalaire` n'est jamais un champ du formulaire générique d'édition (patch.motif serait
   * ambigu avec d'autres motifs de l'app) — seul l'appelant qui connaît le contexte d'un changement
   * de salaire (ex. validerRevisionSalariale) le fournit ; une édition manuelle classique du champ
   * "Salaire brut mensuel" laisse ce motif vide plutôt que d'obliger à le saisir à chaque fois. */
  updateEmployee(id, patch, motifSalaire = '') {
    const list = this.getEmployees();
    const index = list.findIndex(e => e.id === id);
    if (index === -1) return null;
    const avant = list[index];
    // §retour Betty du 14/09/2026 (Rémunération point 1, "historique des salaires") : trace TOUT
    // changement de salaireBrutMensuel, quel que soit le chemin qui l'a déclenché (formulaire
    // d'édition générique ou validation d'une campagne de révision) — un seul point de passage
    // (updateEmployee) plutôt qu'une trace ajoutée séparément à chaque appelant, pour ne jamais en
    // oublier un.
    const historiqueSalaire = (patch.salaireBrutMensuel !== undefined && Number(patch.salaireBrutMensuel) !== Number(avant.salaireBrutMensuel || 0))
      ? [...(avant.historiqueSalaire || []), { date: new Date().toISOString(), ancienMontant: avant.salaireBrutMensuel || 0, nouveauMontant: Number(patch.salaireBrutMensuel), motif: motifSalaire || '', auteurId: this._currentEmployeeId }]
      : avant.historiqueSalaire;
    // §retour Betty du 17/09/2026 : mise en forme automatique du nom/prénom, seulement si le champ
    // est bien fourni dans ce patch (une modification qui ne touche pas au nom, ex. le salaire, ne
    // doit pas être bloquée par ces deux champs).
    if (patch.nom !== undefined) patch = { ...patch, nom: formatNomFamille(patch.nom) };
    if (patch.prenom !== undefined) patch = { ...patch, prenom: formatPrenom(patch.prenom) };
    list[index] = Object.assign({}, avant, patch, { historiqueSalaire, dateModification: new Date().toISOString() });
    this.saveEmployees(list);
    this.logAudit('Modification', 'Salarié', `${list[index].prenom} ${list[index].nom}`);
    return list[index];
  },

  /** §retour Betty du 19/09/2026 (point 1.3, "intercalaire Contrat") : AJOUTE un contrat à la suite
   * (jamais un remplacement) — "pour deux CDD qui se suivent, le second effaçait le premier" jusqu'ici.
   * Ferme le contrat "courant" précédent (dateFin = veille de la nouvelle dateDebut) SEULEMENT s'il
   * n'avait pas déjà sa propre date de fin (un CDD à terme déjà connu garde SA vraie date). Reporte
   * les nouvelles valeurs sur les champs à plat de l'employé via updateEmployee (donc alimente aussi
   * historiqueSalaire au passage si le salaire change) : le reste de l'application, qui lit déjà ces
   * champs à plat à des dizaines d'endroits, reste correct sans être réécrit. dateEmbauche n'est
   * JAMAIS touchée ici — c'est ce qui permet à l'ancienneté de continuer à s'accumuler sans
   * interruption à travers ce changement de contrat. */
  addContrat(employeeId, data) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return null;
    const contrats = (employee.contrats || []).map(c => ({ ...c }));
    if (data.dateDebut) {
      const veille = toISODate(addDays(parseISODateLocal(data.dateDebut), -1)); // addDays (setDate) : -86400000 ms donnait l'avant-veille au lendemain du passage à l'heure d'été
      contrats.forEach(c => { if (!c.dateFin) c.dateFin = veille; });
    }
    // §retour Betty du 22/09/2026 (point 3.1) : poste/classification/statutCadre/etablissementId/
    // dateFinPeriodeEssai reprennent la valeur ACTUELLE du salarié par défaut (comme le faisaient
    // déjà silencieusement pourcentageActivite/horairesHebdo, recopiés côté écran) — un nouveau
    // contrat qui ne précise rien sur ces champs (ex. un simple avenant de salaire créé comme
    // nouveau contrat) ne doit jamais effacer un poste/une classification déjà connus.
    const contrat = Object.assign(makeEmptyContrat(), {
      poste: employee.poste, classification: employee.classification, statutCadre: employee.statutCadre,
      etablissementId: employee.etablissementId, dateFinPeriodeEssai: employee.dateFinPeriodeEssai,
      motifRecours: employee.motifRecours
    }, data, { id: generateId('contrat'), dateCreation: new Date().toISOString() });
    contrats.push(contrat);
    this.updateEmployee(employeeId, {
      contrats,
      ...champsContratAMirorerSurEmploye(contrat)
    }, `Nouveau contrat (${contrat.typeContrat}) à compter du ${formatDate(contrat.dateDebut)}`);
    this.logAudit('Création', 'Contrat', `${employee.prenom} ${employee.nom}`, `${contrat.typeContrat} à compter du ${formatDate(contrat.dateDebut)}`);
    return contrat;
  },

  /** §retour Betty du 22/09/2026 (défaut 1.3, "il faut pouvoir corriger un contrat existant, pas
   * seulement créer le suivant : aujourd'hui une faute de frappe oblige à créer un contrat de
   * plus") : modifie EN PLACE un contrat déjà existant (par id), sans jamais pousser/décaler les
   * contrats voisins (contrairement à addContrat, qui clôture le précédent à la création du
   * suivant — une correction ne doit jamais avoir cet effet de bord). Ne mirore sur les champs à
   * plat de l'employé (source de vérité pour le reste de l'application, voir addContrat) QUE si le
   * contrat corrigé est bien le plus récent : corriger un contrat déjà clos et remplacé depuis ne
   * doit jamais faire régresser la situation actuelle affichée partout ailleurs.
   * §correctif revue de bugs du 22/09/2026 : le repli sur les valeurs ACTUELLES de l'employé (voir
   * plus bas, pour un contrat créé avant le socle enrichi du point 3.1) ne doit jouer que pour CE
   * MÊME cas — le contrat le plus récent, dont les champs à plat de l'employé proviennent
   * précisément de lui. Appliqué sans cette garde à un contrat plus ANCIEN (ex. via "Générer un
   * projet" sur un contrat historique, qui ne soumet que { clauseIds }), il réécrivait
   * silencieusement le poste/la classification/l'établissement d'un contrat déjà clos avec la
   * situation ACTUELLE du salarié — falsifiant un historique qui a valeur de registre. */
  corrigerContrat(employeeId, contratId, data) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return null;
    const contrats = (employee.contrats || []).map(c => ({ ...c }));
    const index = contrats.findIndex(c => c.id === contratId);
    if (index === -1) return null;

    const plusRecent = contrats.slice().sort((a, b) => (b.dateDebut || '').localeCompare(a.dateDebut || ''))[0];
    const estLeContratActuel = plusRecent && plusRecent.id === contratId;

    const repliEmploye = estLeContratActuel ? {
      poste: employee.poste, classification: employee.classification, statutCadre: employee.statutCadre,
      etablissementId: employee.etablissementId, dateFinPeriodeEssai: employee.dateFinPeriodeEssai,
      motifRecours: employee.motifRecours
    } : {};
    const contratCorrige = Object.assign(makeEmptyContrat(), repliEmploye, contrats[index], data);
    contrats[index] = contratCorrige;

    const motif = `Correction du contrat du ${formatDate(contratCorrige.dateDebut)}`;
    const patch = estLeContratActuel
      ? { contrats, ...champsContratAMirorerSurEmploye(contratCorrige) }
      : { contrats };
    this.updateEmployee(employeeId, patch, estLeContratActuel ? motif : '');
    this.logAudit('Modification', 'Contrat', `${employee.prenom} ${employee.nom}`, motif);
    return contratCorrige;
  },

  /** §retour Betty du 19/09/2026 (point 1.3) : reprend le mécanisme historique de l'avenant (texte
   * libre avec type/date/description) mais lui donne la capacité de modifier RÉELLEMENT une valeur —
   * "un avenant... ne modifie rien... le changement de salaire, lui, est tracé ailleurs... deux
   * historiques parallèles qui ne se parlent pas". champModifie/nouvelleValeur restent optionnels
   * (un avenant "Autre" purement narratif n'en a pas besoin) ; quand ils sont fournis, la vraie
   * valeur change sur l'employé (via updateEmployee, qui alimente donc historiqueSalaire au passage
   * si champModifie === 'salaireBrutMensuel' — motifSalaire cite l'avenant, les deux historiques se
   * recoupent enfin) et, si le contrat visé est encore identifiable, sur ce contrat aussi. */
  addAvenant(employeeId, data) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return null;
    const avenant = {
      id: generateId('aven'), type: data.type, date: data.date, description: (data.description || '').trim(),
      contratId: data.contratId || null, champModifie: data.champModifie || null,
      nouvelleValeur: (data.nouvelleValeur !== undefined && data.nouvelleValeur !== '') ? data.nouvelleValeur : null,
      dateEnregistrement: new Date().toISOString()
    };
    const patch = { avenants: [...(employee.avenants || []), avenant] };
    let motifSalaire = '';
    const champsNumeriques = ['salaireBrutMensuel', 'pourcentageActivite', 'horairesHebdo'];
    if (avenant.champModifie && avenant.nouvelleValeur !== null) {
      const valeur = champsNumeriques.includes(avenant.champModifie) ? Number(avenant.nouvelleValeur) : avenant.nouvelleValeur;
      patch[avenant.champModifie] = valeur;
      if (avenant.champModifie === 'salaireBrutMensuel') motifSalaire = `Avenant du ${formatDate(avenant.date)}${avenant.description ? ' : ' + avenant.description : ''}`;
      if (avenant.contratId) {
        patch.contrats = (employee.contrats || []).map(c => c.id === avenant.contratId ? { ...c, [avenant.champModifie]: valeur } : c);
      }
    }
    this.updateEmployee(employeeId, patch, motifSalaire);
    this.logAudit('Création', 'Avenant', `${employee.prenom} ${employee.nom}`, `${avenant.type} du ${formatDate(avenant.date)}${avenant.champModifie ? ' (valeur modifiée réellement)' : ''}`);
    return avenant;
  },

  /** Suppression définitive : nettoie aussi les références qui pointeraient vers ce salarié ailleurs dans l'entreprise (managers, équipes, demandes, documents, favoris). */
  deleteEmployee(id) {
    const employee = this.getEmployeeById(id);
    // Remplace (pas mute) les fiches dont managerIds change : une mutation en place sur le même
    // objet que celui déjà référencé par le cache empêcherait saveEmployees de détecter le
    // changement (comparaison par référence/JSON avant/après toujours égale).
    const list = this.getEmployees().filter(e => e.id !== id).map(e =>
      (e.managerIds || []).includes(id) ? { ...e, managerIds: e.managerIds.filter(m => m !== id) } : e
    );
    this.saveEmployees(list);

    const services = this.getServices();
    let servicesChanged = false;
    services.forEach(s => {
      (s.equipes || []).forEach(eq => {
        if ((eq.managerIds || []).includes(id)) {
          eq.managerIds = eq.managerIds.filter(m => m !== id);
          servicesChanged = true;
        }
      });
    });
    if (servicesChanged) this.saveServices(services);

    this.saveLeaveRequests(this.getLeaveRequests().filter(r => r.employeeId !== id));
    this.saveTeleworkRequests(this.getTeleworkRequests().filter(r => r.employeeId !== id));
    this.saveExpenses(this.getExpenses().filter(n => n.employeeId !== id));
    this.saveDocuments(this.getDocuments().filter(d => d.employeeId !== id));
    // Sprint SIRH premium §10 : un brouillon appartient à son ownerId (qui a commencé la saisie),
    // mais peut aussi cibler un AUTRE salarié via champs.employeeId (un manager brouillonnant pour
    // un tiers) — un id fantôme dans l'un ou l'autre laisserait un brouillon inutilisable (repris,
    // son sélecteur de salarié ne proposerait plus personne de valide) traîner indéfiniment.
    this.saveBrouillons(this.getBrouillons().filter(b => b.ownerId !== id && (!b.champs || b.champs.employeeId !== id)));

    const company = this.getCurrentCompany();

    // §correctif audit du 31/08/2026 : entretiens/idées/tickets support référencent employeeId eux
    // aussi (ajoutés après ce nettoyage — jamais mis à jour depuis) et restaient orphelins, invisibles
    // dans leurs écrans respectifs et potentiellement crashants au rendu (employé introuvable).
    ['supportTickets', 'entretiens', 'idees', 'formations'].forEach(key => {
      const before = company[key] || [];
      const removedIds = before.filter(item => item.employeeId === id).map(item => item.id);
      if (!removedIds.length) return;
      company[key] = before.filter(item => item.employeeId !== id);
      const table = key === 'supportTickets' ? 'support_tickets' : key;
      removedIds.forEach(rowId => this._pushInBackground(window.SupabaseSync.deleteRow(table, rowId, company.id),
        { kind: 'delete', table, companyId: company.id, id: rowId }));
    });

    // §correctif audit du 31/08/2026 : la mutation locale de company.favorites n'était jamais
    // repoussée à Supabase (contrairement à toggleFavoriteEmployee) — l'id fantôme survivait à la
    // prochaine hydratation complète depuis le serveur, qui écrase le cache local.
    let favoritesChanged = false;
    if (company.favorites && !Array.isArray(company.favorites)) {
      if (Object.prototype.hasOwnProperty.call(company.favorites, id)) {
        delete company.favorites[id];
        favoritesChanged = true;
      }
      Object.keys(company.favorites).forEach(userId => {
        const before = company.favorites[userId];
        company.favorites[userId] = before.filter(fid => fid !== id);
        if (company.favorites[userId].length !== before.length) favoritesChanged = true;
      });
    }
    this.saveCurrentCompany(company);
    if (favoritesChanged) this._pushInBackground(window.SupabaseSync.pushFavorites(company.id, company.favorites), { kind: 'blob', blob: 'favorites', companyId: company.id });

    if (employee) this.logAudit('Suppression', 'Salarié', `${employee.prenom} ${employee.nom}`);
  },

  setArchived(id, archived) {
    return this.updateEmployee(id, {
      archive: archived,
      statut: archived ? 'Inactif' : 'Actif'
    });
  },

  // ---- Paramètres / listes de référence ----

  getSettings() {
    const company = this.getCurrentCompany();
    // Fusion avec les défauts : un champ ajouté plus tard (ex. schoolZone) apparaît
    // automatiquement chez les utilisateurs existants sans écraser leurs réglages.
    const settings = Object.assign({}, DEFAULT_SETTINGS, company.settings || {});
    // §10 sprint amélioration : migration silencieuse et unique (par entreprise, par session — pas
    // à chaque lecture) des catégories de salarié depuis les statutPro déjà utilisés. Persistée une
    // seule fois (pas juste calculée à la volée comme les jours fériés) car d'autres structures
    // (règles d'éligibilité de congé, exceptions jours fériés/fermetures) vont référencer ces ids —
    // ils doivent rester stables d'une lecture à l'autre. Écriture directe (pas this.saveSettings)
    // pour ne pas polluer le journal d'audit d'une entrée "Modification Paramètres" fantôme.
    if (company && !settings.categoriesSalarie.length && !_categoriesSalarieMigratedCompanyIds.has(company.id)) {
      _categoriesSalarieMigratedCompanyIds.add(company.id);
      settings.categoriesSalarie = deriveCategoriesSalarieFromStatutPro(this.getEmployees());
      company.settings = settings;
      this.saveCurrentCompany(company);
      this._pushInBackground(window.SupabaseSync.pushSettings(company.id, settings), { kind: 'blob', blob: 'settings', companyId: company.id });
    }
    // §retour Betty du 16/09/2026 : le correctif ci-dessus ne rattrape que les entreprises dont
    // categoriesSalarie était encore VIDE au moment de la lecture — une entreprise déjà migrée
    // AVANT le correctif du 27/08/2026 (qui, lui, ne partait que des statutPro déjà en usage à
    // l'époque) est restée figée avec une liste incomplète pour toujours, sans jamais rattraper le
    // socle standard ajouté depuis. Même principe de réunion que conventionsCollectives ci-dessus :
    // les statuts standards (DEFAULT_SETTINGS.statutsPro) sont TOUJOURS présents, une catégorie
    // personnalisée déjà ajoutée par l'entreprise n'est jamais retirée ni réordonnée.
    if (company && settings.categoriesSalarie.length && DEFAULT_SETTINGS.statutsPro.some(nom => !settings.categoriesSalarie.some(c => c.nom === nom)) && !_categoriesSalarieBaseMigratedCompanyIds.has(company.id)) {
      _categoriesSalarieBaseMigratedCompanyIds.add(company.id);
      const manquants = DEFAULT_SETTINGS.statutsPro.filter(nom => !settings.categoriesSalarie.some(c => c.nom === nom));
      settings.categoriesSalarie = [
        ...settings.categoriesSalarie,
        ...manquants.map((nom, i) => ({ id: generateId('cat'), nom, description: '', ordre: settings.categoriesSalarie.length + i }))
      ];
      company.settings = settings;
      this.saveCurrentCompany(company);
      this._pushInBackground(window.SupabaseSync.pushSettings(company.id, settings), { kind: 'blob', blob: 'settings', companyId: company.id });
    }
    // §correctif retour QA du 27/08/2026 ("la convention collective n'existe pas encore") : dès que
    // la clé conventionsCollectives existe déjà dans company.settings (même vide ou bien plus courte
    // qu'aujourd'hui — capturée telle quelle à la création de l'entreprise, voir makeEmptyCompany),
    // le merge superficiel ci-dessus ne la complète plus jamais avec les entrées officielles ajoutées
    // depuis à DEFAULT_SETTINGS.conventionsCollectives. Contrairement à categoriesSalarie ci-dessus,
    // pas question de recalculer à partir de rien : renderSettingsListCard interdit de retirer une
    // convention officielle (lecture seule, voir readOnlyValues) — tout ce qui manque à la liste
    // officielle actuelle n'a donc jamais pu être un retrait volontaire, seulement des données figées
    // à une version antérieure de la liste. On réunit avec la liste officielle courante (jamais on ne
    // retire), en conservant toute convention ajoutée manuellement par l'entreprise en plus.
    const conventionsOfficielles = DEFAULT_SETTINGS.conventionsCollectives;
    if (company && conventionsOfficielles.some(c => !settings.conventionsCollectives.includes(c)) && !_conventionsCollectivesMigratedCompanyIds.has(company.id)) {
      _conventionsCollectivesMigratedCompanyIds.add(company.id);
      settings.conventionsCollectives = [...new Set([...conventionsOfficielles, ...settings.conventionsCollectives])];
      company.settings = settings;
      this.saveCurrentCompany(company);
      this._pushInBackground(window.SupabaseSync.pushSettings(company.id, settings), { kind: 'blob', blob: 'settings', companyId: company.id });
    }
    // §retour Betty du 16/09/2026 : triée à la LECTURE (jamais persistée triée) — reste correcte
    // quel que soit l'ordre déjà enregistré pour une entreprise existante, sans dépendre d'un
    // rattrapage "une seule fois par entreprise" comme les deux corrections ci-dessus.
    // §retour Betty du 28/09/2026 : dédoublonnée par IDCC au même titre (voir
    // dedupeConventionsCollectivesParIdcc), AVANT le tri pour garder la préférence "catalogue
    // d'abord" décrite là-bas.
    settings.conventionsCollectives = sortConventionsCollectivesParIdcc(dedupeConventionsCollectivesParIdcc(settings.conventionsCollectives));
    return settings;
  },

  saveSettings(settings) {
    const company = this.getCurrentCompany();
    company.settings = settings;
    this.saveCurrentCompany(company);
    this.logAudit('Modification', 'Paramètres', 'Listes et réglages généraux');
    this._pushInBackground(window.SupabaseSync.pushSettings(company.id, settings), { kind: 'blob', blob: 'settings', companyId: company.id });
  },

  /** Index de l'égalité professionnelle femmes-hommes (Code du travail, art. L1142-8) — obligatoire
   * chaque année (publication au plus tard le 1er mars) pour toute entreprise d'au moins 50
   * salariés, amende jusqu'à 1% de la masse salariale annuelle en cas de manquement. Le calcul des
   * 4-5 indicateurs officiels nécessite des données de rémunération fines (bandes d'âge/catégorie)
   * que cette app ne modélise pas : on ne recalcule PAS la note ici (voir index-egapro.travail.gouv.fr
   * pour l'outil officiel), on trace seulement la note obtenue/publiée par année, pour ne plus
   * oublier l'échéance. Remplace l'enregistrement de l'année (pas un cumul). */
  enregistrerIndexEgalite(year, note, datePublication, mesuresCorrectives) {
    const settings = this.getSettings();
    const value = Number(note);
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      return { success: false, error: 'La note doit être un nombre entre 0 et 100.' };
    }
    const indexEgaliteProfessionnelle = Object.assign({}, settings.indexEgaliteProfessionnelle, {
      [year]: { note: value, datePublication: datePublication || '', mesuresCorrectives: mesuresCorrectives || '' }
    });
    settings.indexEgaliteProfessionnelle = indexEgaliteProfessionnelle;
    this.saveSettings(settings);
    this.logAudit('Modification', 'Index égalité professionnelle', `Année ${year} · note ${value}/100${datePublication ? ' · publié le ' + formatDate(datePublication) : ''}`);
    return { success: true };
  },

  // ---- Catégories de salarié (§10 sprint amélioration) ----

  getCategoriesSalarie() {
    return this.getSettings().categoriesSalarie.slice().sort((a, b) => a.ordre - b.ordre);
  },

  addCategorieSalarie(data) {
    const settings = this.getSettings();
    const categorie = Object.assign(makeEmptyCategorieSalarie(), data, { id: generateId('cat'), ordre: settings.categoriesSalarie.length });
    settings.categoriesSalarie = [...settings.categoriesSalarie, categorie];
    this.saveSettings(settings);
    this.logAudit('Création', 'Catégorie de salarié', categorie.nom);
    return categorie;
  },

  updateCategorieSalarie(id, patch) {
    const settings = this.getSettings();
    settings.categoriesSalarie = settings.categoriesSalarie.map(c => c.id === id ? { ...c, ...patch } : c);
    this.saveSettings(settings);
    this.logAudit('Modification', 'Catégorie de salarié', patch.nom || id);
  },

  /** Retire aussi la référence chez tout salarié qui portait cette catégorie (categorieSalarieId
   * redevient null) plutôt que de laisser un id fantôme — même principe que deleteService/employeeId. */
  deleteCategorieSalarie(id) {
    const settings = this.getSettings();
    const categorie = settings.categoriesSalarie.find(c => c.id === id);
    settings.categoriesSalarie = settings.categoriesSalarie.filter(c => c.id !== id);
    this.saveSettings(settings);

    let employeesChanged = false;
    const employees = this.getEmployees().map(e => {
      if (e.categorieSalarieId !== id) return e;
      employeesChanged = true;
      return { ...e, categorieSalarieId: null };
    });
    if (employeesChanged) this.saveEmployees(employees);

    if (categorie) this.logAudit('Suppression', 'Catégorie de salarié', categorie.nom);
  },

  // ---- Services & équipes (catalogue structuré, pas une simple liste de textes) ----

  // ---- Établissements (§12) ----

  getEtablissements() {
    return (this.getCurrentCompany().etablissements || []).slice();
  },

  saveEtablissements(list) {
    const company = this.getCurrentCompany();
    company.etablissements = list;
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushEtablissements(list, company.id), { kind: 'fullResync', table: 'etablissements', companyId: company.id });
  },

  getEtablissementById(id) {
    return this.getEtablissements().find(e => e.id === id) || null;
  },

  addEtablissement(data) {
    const list = this.getEtablissements();
    const etab = Object.assign(makeEmptyEtablissement(), data, { id: generateId('etab') });
    if (etab.principal) list.forEach(e => { e.principal = false; }); // un seul principal à la fois
    list.push(etab);
    this.saveEtablissements(list);
    this.logAudit('Création', 'Établissement', etab.nom);
    return etab;
  },

  updateEtablissement(id, patch) {
    const list = this.getEtablissements();
    const index = list.findIndex(e => e.id === id);
    if (index === -1) return;
    if (patch.principal) list.forEach(e => { e.principal = false; });
    list[index] = Object.assign({}, list[index], patch);
    this.saveEtablissements(list);
    this.logAudit('Modification', 'Établissement', list[index].nom);
  },

  /** Un établissement référencé par au moins un salarié ne peut pas être supprimé (pas d'orphelin),
   * et il en faut toujours au moins un dans l'entreprise (§12). */
  deleteEtablissement(id) {
    const list = this.getEtablissements();
    if (list.length <= 1) return { success: false, error: 'Une entreprise doit avoir au moins un établissement.' };
    const inUse = this.getEmployees().some(e => e.etablissementId === id);
    if (inUse) return { success: false, error: 'Cet établissement est encore rattaché à des salariés.' };
    const etab = list.find(e => e.id === id);
    const remaining = list.filter(e => e.id !== id);
    if (etab && etab.principal && remaining.length) remaining[0].principal = true; // il faut toujours un principal
    this.saveEtablissements(remaining);
    if (etab) this.logAudit('Suppression', 'Établissement', etab.nom);
    return { success: true };
  },

  getServices() {
    return (this.getCurrentCompany().services || []).slice();
  },

  saveServices(list) {
    const company = this.getCurrentCompany();
    company.services = list;
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushServices(list, company.id), { kind: 'fullResync', table: 'services', companyId: company.id });
  },

  getServiceById(id) {
    return this.getServices().find(s => s.id === id) || null;
  },

  addService(nom) {
    const list = this.getServices();
    const service = Object.assign(makeEmptyService(), { id: generateId('svc'), nom });
    list.push(service);
    this.saveServices(list);
    this.logAudit('Création', 'Service', nom);
    return service;
  },

  /** Le service d'un salarié est stocké en texte libre (pas un id) : un renommage doit donc se répercuter sur chaque salarié qui portait l'ancien nom, sinon sa fiche référence un service qui n'existe plus. */
  renameService(id, nom) {
    const list = this.getServices();
    const service = list.find(s => s.id === id);
    if (!service) return;
    const oldNom = service.nom;
    service.nom = nom;
    this.saveServices(list);

    if (oldNom !== nom) {
      // Remplace (pas mute) les fiches concernées : une mutation en place empêcherait le diff de
      // saveEmployees de détecter le changement (voir deleteEmployee pour le même correctif).
      let employeesChanged = false;
      const employees = this.getEmployees().map(e => {
        if (e.service !== oldNom) return e;
        employeesChanged = true;
        return { ...e, service: nom };
      });
      if (employeesChanged) this.saveEmployees(employees);
    }

    this.logAudit('Modification', 'Service', nom);
  },

  /** Idem : un service supprimé doit libérer les salariés qui le référençaient (service + équipe, qui n'existe plus non plus). */
  deleteService(id) {
    const service = this.getServiceById(id);
    this.saveServices(this.getServices().filter(s => s.id !== id));

    if (service) {
      let employeesChanged = false;
      const employees = this.getEmployees().map(e => {
        if (e.service !== service.nom) return e;
        employeesChanged = true;
        return { ...e, service: '', equipe: '' };
      });
      if (employeesChanged) this.saveEmployees(employees);
    }

    if (service) this.logAudit('Suppression', 'Service', service.nom);
  },

  addEquipe(serviceId, nom) {
    const list = this.getServices();
    const service = list.find(s => s.id === serviceId);
    if (!service) return null;
    const equipe = Object.assign(makeEmptyEquipe(), { id: generateId('eq'), nom });
    service.equipes.push(equipe);
    this.saveServices(list);
    this.logAudit('Création', 'Équipe', `${nom} (${service.nom})`);
    return equipe;
  },

  /** Même logique que deleteService : une équipe supprimée doit libérer les salariés qui la référençaient. */
  deleteEquipe(serviceId, equipeId) {
    const list = this.getServices();
    const service = list.find(s => s.id === serviceId);
    if (!service) return;
    const equipe = service.equipes.find(e => e.id === equipeId);
    service.equipes = service.equipes.filter(e => e.id !== equipeId);
    this.saveServices(list);

    if (equipe) {
      let employeesChanged = false;
      const employees = this.getEmployees().map(e => {
        if (e.service !== service.nom || e.equipe !== equipe.nom) return e;
        employeesChanged = true;
        return { ...e, equipe: '' };
      });
      if (employeesChanged) this.saveEmployees(employees);
    }
    if (equipe) this.logAudit('Suppression', 'Équipe', `${equipe.nom} (${service.nom})`);
  },

  setEquipeManagers(serviceId, equipeId, managerIds) {
    const list = this.getServices();
    const service = list.find(s => s.id === serviceId);
    if (!service) return;
    const equipe = service.equipes.find(e => e.id === equipeId);
    if (!equipe) return;
    equipe.managerIds = managerIds;
    this.saveServices(list);
    this.logAudit('Modification', 'Équipe', `Managers de ${equipe.nom} (${service.nom})`);
  },

  // ---- Planning par postes (§10/09/2026) — quarts récurrents hebdomadaires, regroupés par service
  // (voir renderPlanningPostes, app.js) ----

  /** Repousse le blob "profil entreprise" en entier (companies.data, JSONB) — un remplacement
   * COMPLET côté serveur (syncCompanyProfile fait un .update({data}), jamais une fusion), donc
   * toujours repartir de `company` entier plutôt que d'un sous-objet construit à la main, sous peine
   * d'effacer silencieusement les autres champs déjà en base. Même liste de champs exclus que
   * saveCompanyProfile (ceux qui ont leur propre table dédiée) — factorisé ici pour shifts plutôt
   * que dupliqué une nouvelle fois. */
  _pushCompanyDataBlob(company, options) {
    const { id, raisonSociale, employees, etablissements, services, settings, leaveTypes, leaveRequests,
      teleworkRequests, expenses, documents, schoolHolidays, auditLog, favorites, notifications,
      brouillons, _currentEmployeeId, abonnement, delegationsRecues, supportTickets: _exTickets, entretiens: _exEntretiens, idees: _exIdees, moduleLicenses: _exLicences, formations: _exFormations, ...companyData } = company;
    // `options.pointages` : seul savePointages (régularisation) demande l'envoi de la liste des pointages ; partout ailleurs le
    // serveur conserve les siens (voir save_company_profile, 0070).
    this._pushInBackground(window.SupabaseSync.pushCompanyProfile(id, raisonSociale, companyData, Boolean(options && options.pointages)), { kind: 'blob', blob: 'companyProfile', companyId: id });
  },

  getShifts() {
    return (this.getCurrentCompany().shifts || []).slice();
  },

  saveShifts(list) {
    const company = this.getCurrentCompany();
    company.shifts = list;
    this.saveCurrentCompany(company);
    this._pushCompanyDataBlob(company);
  },

  getShiftById(id) {
    return this.getShifts().find(s => s.id === id) || null;
  },

  addShift(data) {
    const list = this.getShifts();
    const shift = Object.assign(makeEmptyShift(), data, { id: generateId('shift') });
    list.push(shift);
    this.saveShifts(list);
    this.logAudit('Création', 'Quart de planning', `${shift.weekday} ${shift.heureDebut}-${shift.heureFin}`);
    return shift;
  },

  updateShift(id, patch) {
    const list = this.getShifts();
    const index = list.findIndex(s => s.id === id);
    if (index === -1) return null;
    list[index] = Object.assign({}, list[index], patch);
    this.saveShifts(list);
    this.logAudit('Modification', 'Quart de planning', `${list[index].weekday} ${list[index].heureDebut}-${list[index].heureFin}`);
    return list[index];
  },

  deleteShift(id) {
    const shift = this.getShiftById(id);
    this.saveShifts(this.getShifts().filter(s => s.id !== id));
    if (shift) this.logAudit('Suppression', 'Quart de planning', `${shift.weekday} ${shift.heureDebut}-${shift.heureFin}`);
  },

  // ---- Échanges de créneaux (§retour Betty du 14/09/2026, Planning point 3) ----

  getShiftSwapRequests() {
    return (this.getCurrentCompany().shiftSwapRequests || []).slice();
  },

  /** Écrit les demandes d'échange dans le cache local SEULEMENT : l'écriture serveur passe par echange_shift_action (0072), seul
   * chemin ouvert à un salarié ou à un manager (le bloc companies.data exige gererParametres). */
  saveShiftSwapRequests(list) {
    const company = this.getCurrentCompany();
    company.shiftSwapRequests = list;
    this.saveCurrentCompany(company);
  },

  /** Envoi serveur d'une action d'échange, en tâche de fond comme le reste des écritures : un refus du serveur (droit, quart déjà
   * repris...) déclenche l'avertissement de synchronisation en haut de l'écran. */
  _echangeShiftServeur(action, requestId, shiftId, accepter) {
    this._pushInBackground(window.SupabaseSync.echangeShiftAction(action, requestId, shiftId, accepter));
  },

  getShiftSwapRequestById(id) {
    return this.getShiftSwapRequests().find(r => r.id === id) || null;
  },

  proposerEchangeShift(shiftId, employeeId) {
    const list = this.getShiftSwapRequests();
    const request = Object.assign(makeEmptyShiftSwapRequest(), { id: generateId('echange'), shiftId, employeeId, dateCreation: new Date().toISOString() });
    list.push(request);
    this.saveShiftSwapRequests(list);
    this._echangeShiftServeur('proposer', request.id, shiftId);
    this.logAudit('Création', 'Échange de créneau', `Proposé par ${this.getEmployeeById(employeeId).prenom} ${this.getEmployeeById(employeeId).nom}`);
    return request;
  },

  accepterEchangeShift(requestId, destinataireId) {
    const list = this.getShiftSwapRequests();
    const index = list.findIndex(r => r.id === requestId);
    if (index === -1 || list[index].statut !== 'proposé') return null;
    list[index] = Object.assign({}, list[index], { destinataireId, statut: 'accepté' });
    this.saveShiftSwapRequests(list);
    this._echangeShiftServeur('accepter', requestId);
    return list[index];
  },

  /** `accepter` : true valide (réaffecte réellement le quart au destinataire), false refuse (le
   * quart reste chez le proposant). Jamais de réaffectation avant cette étape — voir le commentaire
   * en tête de section. */
  traiterEchangeShift(requestId, accepter) {
    const list = this.getShiftSwapRequests();
    const index = list.findIndex(r => r.id === requestId);
    if (index === -1 || list[index].statut !== 'accepté') return null;
    const request = list[index];
    if (accepter) {
      // Réaffectation locale seulement : côté serveur, c'est echange_shift_action qui déplace le quart (un manager n'a pas le droit d'écrire le bloc).
      const quarts = this.getShifts();
      const iq = quarts.findIndex(s => s.id === request.shiftId);
      if (iq !== -1) {
        quarts[iq] = Object.assign({}, quarts[iq], { employeeId: request.destinataireId });
        const company = this.getCurrentCompany();
        company.shifts = quarts;
        this.saveCurrentCompany(company);
        this.logAudit('Modification', 'Quart de planning', `${quarts[iq].weekday} ${quarts[iq].heureDebut}-${quarts[iq].heureFin}`);
      }
      list[index] = Object.assign({}, request, { statut: 'validé', dateTraitement: new Date().toISOString() });
      this.logAudit('Validation', 'Échange de créneau', `Quart réaffecté à ${this.getEmployeeById(request.destinataireId).prenom} ${this.getEmployeeById(request.destinataireId).nom}`);
    } else {
      list[index] = Object.assign({}, request, { statut: 'refusé', dateTraitement: new Date().toISOString() });
      this.logAudit('Refus', 'Échange de créneau', '');
    }
    this.saveShiftSwapRequests(list);
    this._echangeShiftServeur('traiter', requestId, null, Boolean(accepter));
    return list[index];
  },

  // ---- Modèles de semaine (§retour Betty du 14/09/2026, Planning point 5) ----

  getWeekTemplates() {
    return (this.getCurrentCompany().weekTemplates || []).slice();
  },

  saveWeekTemplates(list) {
    const company = this.getCurrentCompany();
    company.weekTemplates = list;
    this.saveCurrentCompany(company);
    this._pushCompanyDataBlob(company);
  },

  getWeekTemplateById(id) {
    return this.getWeekTemplates().find(t => t.id === id) || null;
  },

  enregistrerModeleSemaine(nom, shifts) {
    const list = this.getWeekTemplates();
    // Copie des quarts SANS leur id (un modèle réappliqué génère de nouveaux id, jamais un
    // doublon d'id avec les quarts d'origine qui peuvent encore exister par ailleurs).
    const template = Object.assign(makeEmptyWeekTemplate(), {
      id: generateId('modelesem'), nom,
      shifts: shifts.map(({ employeeId, weekday, heureDebut, heureFin, pauseMinutes }) => ({ employeeId, weekday, heureDebut, heureFin, pauseMinutes })),
      dateCreation: new Date().toISOString()
    });
    list.push(template);
    this.saveWeekTemplates(list);
    this.logAudit('Création', 'Modèle de semaine', nom);
    return template;
  },

  deleteWeekTemplate(id) {
    const template = this.getWeekTemplateById(id);
    this.saveWeekTemplates(this.getWeekTemplates().filter(t => t.id !== id));
    if (template) this.logAudit('Suppression', 'Modèle de semaine', template.nom);
  },

  /** Remplace les quarts des salariés CONCERNÉS PAR LE MODÈLE (jamais toute l'entreprise) par ceux
   * du modèle — un salarié absent du modèle garde ses quarts existants intacts. */
  appliquerModeleSemaine(templateId) {
    const template = this.getWeekTemplateById(templateId);
    if (!template) return null;
    const employeeIdsConcernes = new Set(template.shifts.map(s => s.employeeId));
    const shiftsConserves = this.getShifts().filter(s => !employeeIdsConcernes.has(s.employeeId));
    const nouveauxShifts = template.shifts.map(s => Object.assign(makeEmptyShift(), s, { id: generateId('shift') }));
    this.saveShifts([...shiftsConserves, ...nouveauxShifts]);
    this.logAudit('Application', 'Modèle de semaine', template.nom);
    return nouveauxShifts;
  },

  // ---- Modèles de documents (§retour Betty du 14/09/2026, Module RH point 1) ----

  getDocumentTemplates() {
    return (this.getCurrentCompany().documentTemplates || []).slice();
  },

  saveDocumentTemplates(list) {
    const company = this.getCurrentCompany();
    company.documentTemplates = list;
    this.saveCurrentCompany(company);
    this._pushCompanyDataBlob(company);
  },

  getDocumentTemplateById(id) {
    return this.getDocumentTemplates().find(t => t.id === id) || null;
  },

  addDocumentTemplate(data) {
    const list = this.getDocumentTemplates();
    const template = Object.assign(makeEmptyDocumentTemplate(), data, { id: generateId('modele'), dateCreation: new Date().toISOString() });
    list.push(template);
    this.saveDocumentTemplates(list);
    this.logAudit('Création', 'Modèle de document', template.nom);
    return template;
  },

  updateDocumentTemplate(id, patch) {
    const list = this.getDocumentTemplates();
    const index = list.findIndex(t => t.id === id);
    if (index === -1) return null;
    list[index] = Object.assign({}, list[index], patch, { dateModification: new Date().toISOString() });
    this.saveDocumentTemplates(list);
    this.logAudit('Modification', 'Modèle de document', list[index].nom);
    return list[index];
  },

  /** §retour Betty du 19/09/2026 (revue de la livraison, point 4, "les deux modèles système sont
   * supprimables sans repère") : "Attestation employeur"/"Certificat de travail" (cle non nul, voir
   * seedDocumentTemplatesDefaut) s'affichaient comme un modèle créé à la main, avec le même bouton
   * Supprimer — la suppression ne cassait rien (repli sur corpsOrigine, voir openAttestationEmployeurModal/
   * openCertificatTravailModal) mais faisait disparaître la personnalisation sans le moindre
   * avertissement, un modèle absent de la liste restant pourtant utilisable depuis la fiche salarié.
   * Le bouton Supprimer est retiré côté écran pour ces deux modèles (voir renderParametresModelesDocuments) ;
   * ce garde-fou côté données est la seconde ligne de défense, jamais la seule. */
  deleteDocumentTemplate(id) {
    const template = this.getDocumentTemplateById(id);
    if (template && template.cle) return;
    this.saveDocumentTemplates(this.getDocumentTemplates().filter(t => t.id !== id));
    if (template) this.logAudit('Suppression', 'Modèle de document', template.nom);
  },

  // ---- Clauses de contrat (§retour Betty du 22/09/2026, point 3.1) ----

  /** Même patron que getDocumentTemplates/documentTemplateRepository (CRUD identique, texte fusionné
   * avec fusionnerModeleDocument) — une bibliothèque de clauses réutilisables (non-concurrence,
   * confidentialité...) plutôt qu'à réécrire à chaque contrat. §backfill lazy, plus léger que le
   * marqueur dédié utilisé pour les modèles de document (defaultDocumentTemplatesSeeded) : une
   * bibliothèque de clauses reste un point de départ éditable/supprimable librement, pas une donnée
   * réglementaire à re-garantir après suppression — `undefined` (jamais créée) déclenche le seed une
   * fois, `[]` (le client a tout supprimé depuis) ne le redéclenche jamais. */
  getClausesContrat() {
    const company = this.getCurrentCompany();
    if (company && company.clausesContrat === undefined) {
      company.clausesContrat = seedClausesContratDefaut();
      this.saveCurrentCompany(company);
    }
    return (company.clausesContrat || []).slice();
  },

  saveClausesContrat(list) {
    const company = this.getCurrentCompany();
    company.clausesContrat = list;
    this.saveCurrentCompany(company);
    this._pushCompanyDataBlob(company);
  },

  getClauseContratById(id) {
    return this.getClausesContrat().find(c => c.id === id) || null;
  },

  addClauseContrat(data) {
    const list = this.getClausesContrat();
    const clause = Object.assign(makeEmptyClauseContrat(), data, { id: generateId('clause'), dateCreation: new Date().toISOString() });
    list.push(clause);
    this.saveClausesContrat(list);
    this.logAudit('Création', 'Clause de contrat', clause.nom);
    return clause;
  },

  updateClauseContrat(id, patch) {
    const list = this.getClausesContrat();
    const index = list.findIndex(c => c.id === id);
    if (index === -1) return null;
    list[index] = Object.assign({}, list[index], patch, { dateModification: new Date().toISOString() });
    this.saveClausesContrat(list);
    this.logAudit('Modification', 'Clause de contrat', list[index].nom);
    return list[index];
  },

  deleteClauseContrat(id) {
    const clause = this.getClauseContratById(id);
    this.saveClausesContrat(this.getClausesContrat().filter(c => c.id !== id));
    if (clause) this.logAudit('Suppression', 'Clause de contrat', clause.nom);
  },

  // ---- Pointeuse QR (§11/09/2026) ----

  getPointages() {
    return (this.getCurrentCompany().pointages || []).slice();
  },

  savePointages(list) {
    const company = this.getCurrentCompany();
    company.pointages = list;
    this.saveCurrentCompany(company);
    this._pushCompanyDataBlob(company, { pointages: true });
  },

  /** Écriture locale seule : le serveur a déjà reçu ce pointage par enregistrer_pointage (0068). Ne pousse
   * volontairement PAS le blob companies.data (refusé en silence par RLS à un salarié/manager, et qui,
   * poussé depuis un cache périmé, effacerait les pointages des autres). */
  _savePointagesLocal(list) {
    const company = this.getCurrentCompany();
    company.pointages = list;
    this.saveCurrentCompany(company);
  },

  getPointagesForEmployeeOnDate(employeeId, date) {
    return this.getPointages().filter(p => p.employeeId === employeeId && p.date === date);
  },

  /** Génère (ou régénère) le jeton du QR de pointage d'un établissement — affiché à l'accueil, ce QR
   * est FIXE (voir le commentaire en tête de section) : régénérer invalide immédiatement tous les
   * tirages précédents (perdu, photographié/partagé, changement d'établissement...), sans jamais
   * toucher au reste de la fiche établissement.
   *
   * §retour Betty du 13/09/2026 — cause RÉELLE trouvée après deux correctifs infructueux sur le
   * timing (cache client périmé, puis course d'écriture) : etablissements_write
   * (0002_rls_policies.sql) exige gererParametres pour TOUTE écriture sur etablissements, mais le
   * bouton "QR de pointage" est explicitement montré aux MANAGERS (écran Pointeuse), qui n'ont PAS
   * cette permission par défaut. updateEtablissement (écriture locale + synchronisation générique
   * en arrière-plan) reste utilisé pour la mise à jour locale immédiate et le journal d'audit, mais
   * sa synchronisation vers Supabase échouait SILENCIEUSEMENT pour un manager (rejetée par RLS) : le
   * jeton n'atteignait jamais le serveur, quel que soit le nombre de tentatives. Passe désormais par
   * regenerate_pointage_token (0050), une fonction dédiée qui ne touche QUE ce champ, avec sa
   * propre vérification de rôle (manager/rh/proprietaire, le même critère que l'affichage du
   * bouton) — attendue ici pour que le QR affiché juste après soit immédiatement scannable. */
  async regenererPointageToken(etablissementId) {
    // §retour Betty du 14/09/2026 : ce secret n'est plus jamais conservé côté client (voir
    // enregistrerPointage et openPointageQrModal, app.js) — rien à écrire en local ici, seulement le
    // transmettre au serveur (pointage_secrets, 0051_pointage_rotation.sql).
    const token = generateId('pqr');
    try {
      await window.SupabaseSync.regeneratePointageTokenRemote(etablissementId, token);
      return { success: true, token };
    } catch (err) {
      // §correctif audit du 16/09/2026 : le rappel ci-dessous affiche déjà un toast d'erreur, mais
      // l'appelant (openPointageQrModalContent, app.js) affichait ENSUITE "Secret régénéré." sans
      // condition — l'utilisateur voyait les deux messages contradictoires et croyait le secret
      // régénéré alors que l'ancien (potentiellement fuité, raison même du bouton) reste valide.
      console.error('Synchronisation du secret de pointage vers le serveur impossible.', err);
      if (this.onSaveError) this.onSaveError('Le secret n\'a pas pu être régénéré côté serveur. Réessayez, ou contactez votre RH si ça persiste.');
      return { success: false, token: null };
    }
  },

  /** Un scan bascule entre arrivée et départ pour LA MÊME journée : s'il existe déjà un pointage
   * OUVERT (arrivée sans départ) pour ce salarié aujourd'hui, ce scan le CLÔTURE (départ) ; sinon il
   * en ouvre un nouveau (arrivée). Gère ainsi une pause déjeuner (sortie puis retour) sans logique
   * supplémentaire : plusieurs pointages fermés le même jour s'additionnent simplement au calcul des
   * heures travaillées.
   *
   * §retour Betty du 14/09/2026 (revue concurrentielle, Pointeuse QR point 1, "empêcher le pointage à
   * distance") : `code` n'est plus un jeton fixe comparé à une valeur en cache — il change toutes les
   * 30 secondes (voir openPointageQrModal, app.js) et sa validité est vérifiée ENTIÈREMENT côté
   * serveur (verifier_pointage_code, 0051_pointage_rotation.sql), qui ne renvoie jamais le secret
   * lui-même. Contrepartie assumée : sans connexion réseau au moment du scan, un pointage ne peut
   * plus être validé du tout (il n'y a plus de secret côté client sur lequel se replier) — un mode
   * hors ligne, s'il est construit un jour, devra composer avec cette contrainte plutôt que la
   * contourner. */
  async enregistrerPointage(employeeId, etablissementId, code) {
    const etablissement = this.getEtablissementById(etablissementId);
    if (!etablissement) {
      return { success: false, error: 'QR code invalide ou expiré.' };
    }
    let valide = false;
    try {
      valide = await window.SupabaseSync.verifierPointageCode(etablissementId, code);
    } catch (err) {
      return { success: false, error: 'Connexion au serveur indisponible : le QR ne peut pas être vérifié pour le moment, réessayez.' };
    }
    if (!valide) {
      return { success: false, error: 'QR code invalide ou expiré.' };
    }
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };

    const now = new Date();
    const date = toISODate(now);
    const heure = now.toTimeString().slice(0, 5);
    const list = this.getPointages();
    const todaysList = list.filter(p => p.employeeId === employeeId && p.date === date);
    // §retour Betty du 22/09/2026 (revue de bugs, "tour de l'application") : un pointage ouvert la
    // veille (arrivée juste avant minuit, ex. 23:50, jamais clôturé) n'était cherché QUE dans la
    // liste du jour — le scan de départ, une fois minuit passé, ne le trouvait donc jamais et créait
    // à tort une NOUVELLE arrivée à la place de clôturer la vraie. Cette arrivée fantôme restait
    // ensuite ouverte jusqu'au scan suivant (parfois le soir même), qui la clôturait en fusionnant
    // deux quarts sans rapport en un seul bloc de ~15h — l'horaire de nuit réel disparaissait des
    // totaux pendant qu'un bloc fabriqué apparaissait à sa place. Recherche élargie à hier : un
    // pointage plus ancien encore ouvert reste un vrai oubli, volontairement PAS récupéré
    // silencieusement ici (voir regulariserPointage/ajouterPointageOublie, la correction manuelle
    // reste le seul chemin au-delà d'un jour).
    const hier = toISODate(new Date(now.getTime() - 24 * 60 * 60 * 1000));
    const ouvert = list
      .filter(p => p.employeeId === employeeId && (p.date === date || p.date === hier) && p.heureArrivee && !p.heureDepart)
      .sort((a, b) => `${b.date} ${b.heureArrivee}`.localeCompare(`${a.date} ${a.heureArrivee}`))[0];

    if (ouvert) {
      const departAvant = ouvert.heureDepart;
      ouvert.heureDepart = heure;
      try {
        await window.SupabaseSync.enregistrerPointageServeur(etablissementId, code, ouvert);
      } catch (err) {
        ouvert.heureDepart = departAvant;
        return { success: false, error: "Le pointage n'a pas pu être enregistré sur le serveur : " + ((err && err.message) || "erreur inconnue") + ". Réessayez." };
      }
      this._savePointagesLocal(list);
      this.logAudit('Modification', 'Pointage', `${employee.prenom} ${employee.nom} · départ ${heure}`);
      // Inclut le pointage tout juste clôturé (peut dater d'hier pour un quart de nuit) + les autres
      // pointages déjà clos aujourd'hui (ex. pause déjeuner) — jamais compté deux fois si `ouvert`
      // appartenait déjà à la liste du jour (cas normal, non nocturne).
      const autresAujourdhui = todaysList.filter(p => p.id !== ouvert.id);
      const dureeMinutes = computeDureeTravailleeMinutes(ouvert) + autresAujourdhui.reduce((sum, p) => sum + computeDureeTravailleeMinutes(p), 0);
      return { success: true, type: 'depart', heure, dureeMinutes };
    }

    const pointage = Object.assign(makeEmptyPointage(), { id: generateId('pointage'), employeeId, etablissementId, date, heureArrivee: heure });
    try {
      await window.SupabaseSync.enregistrerPointageServeur(etablissementId, code, pointage);
    } catch (err) {
      return { success: false, error: "Le pointage n'a pas pu être enregistré sur le serveur : " + ((err && err.message) || "erreur inconnue") + ". Réessayez." };
    }
    list.push(pointage);
    this._savePointagesLocal(list);
    this.logAudit('Création', 'Pointage', `${employee.prenom} ${employee.nom} · arrivée ${heure}`);
    return { success: true, type: 'arrivee', heure };
  },

  /** §retour Betty du 14/09/2026 (Pointeuse QR point 2, "régularisation par le manager") : un
   * salarié oublie de pointer, ça arrive tous les jours. Corrige un pointage EXISTANT (jamais une
   * création libre sans lien avec un vrai jour travaillé — voir openRegulariserPointageModal côté
   * UI, qui liste les pointages du salarié plutôt que de laisser saisir une date au hasard),
   * toujours avec un motif obligatoire et une trace d'auteur, même principe que "Régulariser" côté
   * congés. */
  regulariserPointage(pointageId, patch, motif, auteurId) {
    const list = this.getPointages();
    const index = list.findIndex(p => p.id === pointageId);
    if (index === -1) return { success: false, error: 'Pointage introuvable.' };
    if (!motif || !motif.trim()) return { success: false, error: 'Indiquez un motif pour cette régularisation.' };
    const avant = list[index];
    list[index] = Object.assign({}, avant, patch, {
      regularisation: { auteurId, motif: motif.trim(), date: new Date().toISOString(), avant: { heureArrivee: avant.heureArrivee, heureDepart: avant.heureDepart } }
    });
    this.savePointages(list);
    const employee = this.getEmployeeById(avant.employeeId);
    this.logAudit('Modification', 'Pointage', `${employee ? `${employee.prenom} ${employee.nom}` : avant.employeeId} · ${avant.date} · régularisation manager · ${motif.trim()}`);
    return { success: true, pointage: list[index] };
  },

  /** Crée un pointage manquant pour un jour donné (l'oubli TOTAL, pas seulement une heure fausse) —
   * même garde-fous que regulariserPointage (motif obligatoire, trace d'auteur). */
  ajouterPointageOublie(employeeId, etablissementId, date, heureArrivee, heureDepart, motif, auteurId) {
    if (!motif || !motif.trim()) return { success: false, error: 'Indiquez un motif pour cette régularisation.' };
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    const list = this.getPointages();
    const pointage = Object.assign(makeEmptyPointage(), {
      id: generateId('pointage'), employeeId, etablissementId, date, heureArrivee, heureDepart: heureDepart || null,
      regularisation: { auteurId, motif: motif.trim(), date: new Date().toISOString(), avant: null }
    });
    list.push(pointage);
    this.savePointages(list);
    this.logAudit('Création', 'Pointage', `${employee.prenom} ${employee.nom} · ${date} · ajouté par le manager (oubli) · ${motif.trim()}`);
    return { success: true, pointage };
  },

  /** §retour Betty du 14/09/2026 (Pointeuse QR point 4, "rapport mensuel validé par le salarié") :
   * { 'AAAA-MM': { statut, commentaire, date } } sur le salarié — même patron que
   * ticketsAjustements/variablesPaie (mois-clé, remplace plutôt qu'accumule). C'est cette
   * confirmation explicite qui donne sa valeur probante au décompte en cas de litige, pas un
   * silence qui vaudrait acceptation tacite. */
  validerPointagesMensuels(employeeId, year, month, statut, commentaire) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    if (statut === 'conteste' && !(commentaire || '').trim()) {
      return { success: false, error: 'Indiquez ce qui vous semble incorrect pour contester ce mois.' };
    }
    const monthKey = ticketsMonthKey(year, month);
    const validations = Object.assign({}, employee.pointageValidationsMensuelles, {
      [monthKey]: { statut, commentaire: (commentaire || '').trim(), date: new Date().toISOString() }
    });
    this.updateEmployee(employeeId, { pointageValidationsMensuelles: validations });
    this.logAudit(statut === 'valide' ? 'Validation' : 'Contestation', 'Pointage mensuel', `${employee.prenom} ${employee.nom} · ${monthKey}${commentaire ? ' · ' + commentaire.trim() : ''}`);
    return { success: true };
  },

  // ---- Vacances scolaires (paramétrables par zone) ----

  getSchoolHolidays() {
    return this.getCurrentCompany().schoolHolidays || seedSchoolHolidays();
  },

  saveSchoolHolidays(data) {
    const company = this.getCurrentCompany();
    company.schoolHolidays = data;
    this.saveCurrentCompany(company);
    this.logAudit('Modification', 'Vacances scolaires', data.anneeScolaire || '');
    this._pushInBackground(window.SupabaseSync.pushSchoolHolidays(company.id, data), { kind: 'blob', blob: 'schoolHolidays', companyId: company.id });
  },

  // ---- Types de congés (paramétrables) ----

  getLeaveTypes() {
    const company = this.getCurrentCompany();
    // §retour Betty du 16/09/2026 (légende du Calendrier entreprise, "tu vas mettre dans
    // exceptionnel") : les congés liés à un événement familial rare (mariage, décès, naissance,
    // enfant malade, annonce de handicap) avaient chacun leur propre couleur — trop de teintes
    // différentes dans la légende pour des types peu fréquents. Recolorés une seule fois sur la
    // couleur du type "Exceptionnel" déjà existant (jamais réappliqué ensuite, pour ne jamais
    // écraser un choix de couleur refait depuis Paramètres > Types de congés après ce jour).
    // Marqueur posé directement sur `company` (jamais sur settings/getSettings, appelé par de
    // nombreux tests existants sans mock SupabaseSync — passer par lui ici casserait leur appel à
    // getLeaveTypes(), jusqu'ici toujours sans effet de bord réseau).
    if (company && !company.couleursEvenementsFamiliauxUnifiees) {
      const types = company.leaveTypes || [];
      const exceptionnel = types.find(t => leaveTypeNameMatches(t.nom, 'Exceptionnel'));
      let changed = false;
      if (exceptionnel) {
        types.forEach(t => {
          if (NOMS_EVENEMENTS_FAMILIAUX_UNIFIES.some(nom => leaveTypeNameMatches(t.nom, nom)) && t.couleur !== exceptionnel.couleur) {
            t.couleur = exceptionnel.couleur;
            changed = true;
          }
        });
      }
      company.couleursEvenementsFamiliauxUnifiees = true;
      if (changed) this.saveLeaveTypes(types); // persiste + pousse vers Supabase (couvre aussi le marqueur, même objet company)
      else this.saveCurrentCompany(company); // rien à recolorer : seul le marqueur doit être persisté, en local (jamais de push réseau ici)
    }
    // §retour Betty du 22/09/2026 (défaut 1.2) : natureAcquisition (makeEmptyLeaveType) n'existait pas
    // avant ce correctif — les types déjà créés chez une entreprise existante n'ont donc jamais
    // 'ouverte' dessus (Object.assign(makeEmptyLeaveType(), ...) n'a joué qu'à LEUR création, jamais
    // rejoué depuis), même s'ils portent l'un des 9 noms concernés. Même patron idempotent que la
    // recoloration ci-dessus (marqueur dédié, jamais réappliqué si l'entreprise a depuis changé ce
    // champ elle-même via Paramètres).
    if (company && !company.natureAcquisitionEvenementsFamiliauxAppliquee) {
      const types = company.leaveTypes || [];
      const nomsOuverts = ['Mariage / PACS', 'Mariage d\'un enfant', 'Décès', 'Décès d\'un enfant', 'Annonce de handicap ou maladie grave d\'un enfant', 'Enfant malade', 'Formation', 'Naissance / adoption', 'Exceptionnel'];
      let changedNature = false;
      types.forEach(t => {
        if (nomsOuverts.some(nom => leaveTypeNameMatches(t.nom, nom)) && t.natureAcquisition !== 'ouverte') {
          t.natureAcquisition = 'ouverte';
          changedNature = true;
        }
      });
      company.natureAcquisitionEvenementsFamiliauxAppliquee = true;
      if (changedNature) this.saveLeaveTypes(types);
      else this.saveCurrentCompany(company);
    }
    return company.leaveTypes.slice().sort((a, b) => a.ordre - b.ordre);
  },

  saveLeaveTypes(list) {
    const company = this.getCurrentCompany();
    company.leaveTypes = list;
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushLeaveTypes(list, company.id), { kind: 'fullResync', table: 'leave_types', companyId: company.id });
  },

  getLeaveTypeById(id) {
    return this.getLeaveTypes().find(t => t.id === id) || null;
  },

  addLeaveType(data) {
    const list = this.getLeaveTypes();
    const type = Object.assign(makeEmptyLeaveType(), data, {
      id: generateId('lt'),
      ordre: list.length
    });
    list.push(type);
    this.saveLeaveTypes(list);
    this.logAudit('Création', 'Type de congé', type.nom);
    return type;
  },

  updateLeaveType(id, patch) {
    const list = this.getLeaveTypes();
    const index = list.findIndex(t => t.id === id);
    if (index === -1) return null;
    list[index] = Object.assign({}, list[index], patch);
    this.saveLeaveTypes(list);
    this.logAudit('Modification', 'Type de congé', list[index].nom);
    return list[index];
  },

  duplicateLeaveType(id) {
    const source = this.getLeaveTypeById(id);
    if (!source) return null;
    return this.addLeaveType(Object.assign({}, source, { id: undefined, nom: source.nom + ' (copie)' }));
  },

  deleteLeaveType(id) {
    const type = this.getLeaveTypeById(id);
    // §correctif audit du 31/08/2026 : un AUTRE type peut pointer vers celui-ci via
    // compteurPartageAvecId (partage de compteur, §3), et une fermeture d'entreprise peut le
    // référencer via decompteTypeId (§9) — sans ce nettoyage, l'id supprimé restait pointé dans le
    // vide (arrêt silencieux du partage de compteur ; nouvelles demandes de fermeture générées avec
    // un typeId qui ne résout plus jamais vers aucun type réel).
    const otherTypes = this.getLeaveTypes().filter(t => t.id !== id);
    let typesChanged = false;
    const remainingTypes = otherTypes.map(t => {
      if (t.compteurPartageAvecId === id) { typesChanged = true; return { ...t, compteurPartageAvecId: null }; }
      return t;
    });
    this.saveLeaveTypes(remainingTypes);
    if (typesChanged) this.logAudit('Modification', 'Type de congé', 'Partage de compteur retiré (type source supprimé)');

    const settings = this.getSettings();
    if ((settings.fermetures || []).some(f => f.decompteTypeId === id)) {
      settings.fermetures = settings.fermetures.map(f => f.decompteTypeId === id ? { ...f, decompteTypeId: null } : f);
      this.saveSettings(settings);
    }

    this.saveLeaveRequests(this.getLeaveRequests().filter(r => r.typeId !== id));
    if (type) this.logAudit('Suppression', 'Type de congé', type.nom);
  },

  reorderLeaveType(id, direction) {
    const list = this.getLeaveTypes();
    const index = list.findIndex(t => t.id === id);
    const swapWith = direction === 'up' ? index - 1 : index + 1;
    if (index === -1 || swapWith < 0 || swapWith >= list.length) return;
    const tmp = list[index].ordre;
    list[index].ordre = list[swapWith].ordre;
    list[swapWith].ordre = tmp;
    this.saveLeaveTypes(list);
    this.logAudit('Modification', 'Type de congé', `Réordonnancement : ${list[index].nom}`);
  },

  // ---- Demandes de congés ----

  getLeaveRequests() {
    return this.getCurrentCompany().leaveRequests.slice().sort((a, b) => new Date(b.dateCreation) - new Date(a.dateCreation));
  },

  /** Même logique que saveEmployees : ne pousser que ce qui a changé — le cache local contient
   * aussi les demandes des collègues (lecture seule pour la plupart des rôles), et certaines de ces
   * entrées sont des versions "redactées" (calendrier général, voir supabase-client.js) qui ne
   * doivent JAMAIS être renvoyées comme si c'étaient des demandes complètes. */
  saveLeaveRequests(list) {
    const company = this.getCurrentCompany();
    const previous = company.leaveRequests;
    company.leaveRequests = list;
    this.saveCurrentCompany(company);
    const added = list.filter(r => !r._redacted && !previous.some(p => p.id === r.id));
    const modified = list.filter(r => {
      if (r._redacted) return false;
      const old = previous.find(p => p.id === r.id);
      return old && JSON.stringify(old) !== JSON.stringify(r);
    });
    const removedIds = previous.filter(p => !p._redacted && !list.some(r => r.id === p.id)).map(p => p.id);
    const envois = [];
    if (added.length || modified.length) envois.push(this._pushInBackground(window.SupabaseSync.pushLeaveRequests({ added, modified }, company.id),
      { kind: 'idClassified', table: 'leave_requests', companyId: company.id, insertIds: added.map(r => r.id), updateIds: modified.map(r => r.id) }));
    removedIds.forEach(id => envois.push(this._pushInBackground(window.SupabaseSync.deleteRow('leave_requests', id, company.id),
      { kind: 'delete', table: 'leave_requests', companyId: company.id, id })));
    // Vrai quand tout est enregistré sur le serveur : lu par l'import de l'historique pour dire la vérité à l'utilisateur.
    return Promise.all(envois).then(resultats => resultats.every(Boolean));
  },

  getLeaveRequestById(id) {
    return this.getLeaveRequests().find(r => r.id === id) || null;
  },

  getLeaveRequestsForEmployee(employeeId) {
    return this.getLeaveRequests().filter(r => r.employeeId === employeeId);
  },

  async addLeaveRequest(data) {
    const list = this.getLeaveRequests();
    const now = new Date().toISOString();
    const leaveType = this.getLeaveTypeById(data.typeId);
    const rawWorkflow = (leaveType && leaveType.workflow) || [];
    const { workflow, overrides, escalated } = await resolveWorkflowWithFallback(data.employeeId, rawWorkflow, 'absence', leaveType && leaveType.workflowValidatorOverrides);
    const request = Object.assign(makeEmptyLeaveRequest(), data, {
      id: generateId('lr'),
      workflow,
      workflowValidatorOverrides: overrides,
      etapeIndex: computeInitialWorkflowStep(workflow),
      statut: computeInitialWorkflowStatus(workflow) || 'Validé',
      historique: [{ date: now, action: 'Demande créée' }],
      dateCreation: now,
      dateModification: now
    });
    list.push(request);
    this.saveLeaveRequests(list);
    const employee = this.getEmployeeById(request.employeeId);
    this.logAudit('Création', 'Demande de congé', `${employee ? employee.prenom + ' ' + employee.nom : '—'} · ${leaveType ? leaveType.nom : '—'}`);
    // Jamais .then/.catch chaîné sur _pushInBackground (déjà utilisé pour le sync cache ci-dessus,
    // sémantique différente) : un échec Slack ne doit produire NI toast NI blocage, juste un
    // .catch(()=>{}) silencieux — l'utilisateur n'a même pas besoin de savoir que Slack existe.
    if (request.statut === 'En attente' && employee) {
      window.SupabaseSync.notifySlack('🏖️', 'Nouvelle demande de congé', `${employee.prenom} ${employee.nom} · ${libelleAbsencePartage(leaveType)}`).catch(() => {});
      notifyValidatorsByEmailForNewRequest(request.id, 'conge');
    }
    // §correctif audit du 23/08/2026 (2.3) : `workflowEscalated` n'est JAMAIS mis sur `request`
    // lui-même (donc jamais sauvegardé/poussé vers Supabase, uniquement sur la copie retournée ici)
    // — c'est un signal ponctuel pour que app.js prévienne l'auteur que la chaîne de validation a dû
    // être réajustée (aucun validateur "naturel" trouvé pour une étape), pas un champ durable.
    if (escalated) return Object.assign({}, request, { workflowEscalated: true });
    return request;
  },

  /** §correctif audit du 23/08/2026 (§7.5) : demande générée par une fermeture imposée (jamais
   * saisie par le salarié) — toujours Validé, aucune chaîne de validation (contrairement à
   * addLeaveRequest ci-dessus, qui reprend systématiquement le workflow configuré sur le type :
   * une fermeture décidée par l'entreprise n'a pas à repasser par une validation manager/RH). */
  addFermetureLeaveRequest(data) {
    const list = this.getLeaveRequests();
    const now = new Date().toISOString();
    const request = Object.assign(makeEmptyLeaveRequest(), data, {
      id: generateId('lr'),
      workflow: [],
      etapeIndex: -1,
      statut: 'Validé',
      historique: [{ date: now, action: 'Fermeture imposée (générée automatiquement)' }],
      dateCreation: now,
      dateModification: now
    });
    list.push(request);
    this.saveLeaveRequests(list);
    return request;
  },

  /** §retour Betty du 14/09/2026 ("continue avec un autre point gratuit", Congés) : import Excel de
   * l'historique des absences — gros gain pour une entreprise qui arrive sur Nexus avec des congés
   * déjà pris ailleurs, ou pour une saisie groupée par RH plutôt qu'une demande à la fois (voir
   * l'aperçu/le mapping dans app.js). Toujours Validé, sans chaîne de validation, exactement comme
   * addFermetureLeaveRequest ci-dessus et pour la même raison : une absence déjà passée n'a plus de
   * sens à faire "valider" par un manager. Aucun ajustement de compteur séparé requis : le solde
   * consommé se calcule en filtrant les demandes Validé (voir getQuotasForEmployee, app.js), donc
   * cette demande s'y ajoute automatiquement comme n'importe quelle autre. */
  importerAbsenceHistorique(data) {
    const list = this.getLeaveRequests();
    const now = new Date().toISOString();
    const request = Object.assign(makeEmptyLeaveRequest(), data, {
      id: generateId('lr'),
      workflow: [],
      workflowValidatorOverrides: {},
      etapeIndex: -1,
      statut: 'Validé',
      historique: [{ date: now, action: 'Import historique (absence antérieure à l\'utilisation de Nexus)' }],
      dateCreation: now,
      dateModification: now
    });
    list.push(request);
    this.saveLeaveRequests(list);
    return request;
  },

  /** Import de l'historique en un seul lot : une seule sauvegarde et un seul envoi au serveur, au lieu d'un par ligne. Rend `envoi` : promesse vraie quand tout est
   * enregistré sur le serveur (faux sinon), pour que l'écran annonce le vrai résultat. */
  importerAbsencesHistoriqueLot(lignes) {
    const list = this.getLeaveRequests().slice();
    const now = new Date().toISOString();
    const creees = lignes.map(data => Object.assign(makeEmptyLeaveRequest(), data, {
      id: generateId('lr'),
      workflow: [],
      workflowValidatorOverrides: {},
      etapeIndex: -1,
      statut: 'Validé',
      historique: [{ date: now, action: 'Import historique (absence antérieure à l\'utilisation de Nexus)' }],
      dateCreation: now,
      dateModification: now
    }));
    creees.forEach(r => list.push(r));
    const envoi = creees.length ? this.saveLeaveRequests(list) : Promise.resolve(true);
    return { requests: creees, envoi };
  },

  /** Supprime définitivement une demande (le serveur n'autorise que qui gère les utilisateurs, les paramètres ou les absences, et jamais sa propre demande hors mode
   * mise en service). Rend { request, envoi } ou null si elle n'existe pas. */
  supprimerLeaveRequest(id) {
    const list = this.getLeaveRequests();
    const request = list.find(r => r.id === id);
    if (!request) return null;
    const envoi = this.saveLeaveRequests(list.filter(r => r.id !== id));
    return { request, envoi };
  },

  updateLeaveRequest(id, patch) {
    const list = this.getLeaveRequests();
    const index = list.findIndex(r => r.id === id);
    if (index === -1) return null;
    list[index] = Object.assign({}, list[index], patch, { dateModification: new Date().toISOString() });
    this.saveLeaveRequests(list);
    return list[index];
  },

  /** §24 : "Prolonger l'arrêt" — conserve le lien avec l'arrêt initial (même enregistrement,
   * pas une nouvelle demande) et garde l'historique de chaque prolongation plutôt que d'écraser
   * silencieusement l'ancienne date de fin. */
  prolongerArretMaladie(id, nouvelleDateFin, justificatif) {
    const list = this.getLeaveRequests();
    const index = list.findIndex(r => r.id === id);
    if (index === -1) return { success: false, error: 'Demande introuvable.' };
    const request = list[index];
    if (nouvelleDateFin <= request.dateFin) {
      return { success: false, error: 'La nouvelle date de fin doit être après la date de fin actuelle.' };
    }
    // Les jours nouvellement couverts par la prolongation doivent subir le même contrôle qu'à la
    // création (cf. hasActiveRequestOverlap côté app.js) : sans ce contrôle, un télétravail approuvé
    // APRÈS la création de l'arrêt (donc jamais vérifié contre lui) pourrait rester en conflit silencieux
    // une fois l'arrêt prolongé sur cette même date.
    const conflictingTelework = this.getTeleworkRequests().some(r =>
      r.employeeId === request.employeeId && r.statut !== 'Refusé' && r.statut !== 'Annulé' &&
      r.dateDebut <= nouvelleDateFin && r.dateFin >= request.dateFin);
    if (conflictingTelework) {
      return { success: false, error: 'Cette prolongation chevauche une demande de télétravail active pour ce salarié. Traitez-la d\'abord.' };
    }
    const employee = this.getEmployeeById(request.employeeId);
    const type = this.getLeaveTypeById(request.typeId);
    const prolongations = (request.prolongations || []).concat([{
      date: new Date().toISOString(),
      ancienneDateFin: request.dateFin,
      nouvelleDateFin,
      justificatif: justificatif || null
    }]);
    list[index] = Object.assign({}, request, {
      dateFin: nouvelleDateFin,
      nbJours: computeWorkingDays(request.dateDebut, nouvelleDateFin, false, employee, this.getSettings()),
      prolongations,
      dateModification: new Date().toISOString()
    });
    this.saveLeaveRequests(list);
    this.logAudit('Modification', 'Prolongation arrêt', `${employee.prenom} ${employee.nom} · ${type.nom} · jusqu'au ${formatDate(nouvelleDateFin)}`);
    return { success: true, request: list[index] };
  },

  /** Régularisation d'une demande de congé/absence déjà VALIDÉE (typiquement pour corriger une
   * erreur de saisie ou refléter ce qui s'est réellement passé) : corrige type et/ou dates SUR LE
   * MÊME enregistrement (comme prolongerArretMaladie ci-dessus), en conservant l'historique de
   * chaque régularisation plutôt que d'écraser silencieusement l'ancienne valeur. Repasse par les
   * mêmes contrôles qu'à la création (période d'emploi, chevauchement congé/congé conscient des
   * demi-journées, chevauchement congé/télétravail) — répliqués ici plutôt que d'appeler les
   * fonctions équivalentes d'app.js, pour ne pas faire dépendre la couche données de la couche UI. */
  regulariserDemande(id, { typeId, dateDebut, dateFin, demiJournee, motif }) {
    const list = this.getLeaveRequests();
    const index = list.findIndex(r => r.id === id);
    if (index === -1) return { success: false, error: 'Demande introuvable.' };
    const request = list[index];
    const type = this.getLeaveTypeById(typeId);
    if (!type) return { success: false, error: 'Type de congé introuvable.' };
    if (!dateDebut || !dateFin || dateFin < dateDebut) {
      return { success: false, error: 'La date de fin ne peut pas être avant la date de début.' };
    }
    const employee = this.getEmployeeById(request.employeeId);
    if (employee.dateEmbauche && dateDebut < employee.dateEmbauche) {
      return { success: false, error: `La date de début ne peut pas être avant la date d'embauche (${formatDate(employee.dateEmbauche)}).` };
    }
    if (employee.dateDepart && dateFin > employee.dateDepart) {
      return { success: false, error: `La date de fin ne peut pas être après la date de départ (${formatDate(employee.dateDepart)}).` };
    }

    const demi = demiJournee || null;
    const bothSingleDay = dateDebut === dateFin;
    // Conflit sauf si les deux sont des demi-journées complémentaires sur une même date isolée
    // (même logique que hasConflictingLeaveRequest côté app.js).
    const isConflict = (r) => {
      if (!(r.dateDebut <= dateFin && r.dateFin >= dateDebut)) return false;
      const sameSingleDay = bothSingleDay && r.dateDebut === r.dateFin;
      if (!sameSingleDay) return true;
      if (!demi || !r.demiJournee) return true;
      return demi === r.demiJournee;
    };
    const hasCongeConflict = list.some(r =>
      r.id !== id && r.employeeId === request.employeeId && r.typeId !== typeId &&
      r.statut !== 'Refusé' && r.statut !== 'Annulé' && isConflict(r));
    if (hasCongeConflict) {
      return { success: false, error: 'Ces nouvelles dates chevauchent une autre demande de congé/absence active de ce salarié.' };
    }
    const hasTeleworkConflict = this.getTeleworkRequests().some(r =>
      r.employeeId === request.employeeId && r.statut !== 'Refusé' && r.statut !== 'Annulé' &&
      r.dateDebut <= dateFin && r.dateFin >= dateDebut);
    if (hasTeleworkConflict) {
      return { success: false, error: 'Ces nouvelles dates chevauchent une demande de télétravail active de ce salarié.' };
    }

    const nbJours = computeWorkingDays(dateDebut, dateFin, Boolean(demi), employee, this.getSettings(), type.uniteDecompte);
    if (nbJours <= 0) {
      return { success: false, error: 'Ces nouvelles dates ne couvrent aucun jour travaillé pour ce salarié.' };
    }

    const ancienType = this.getLeaveTypeById(request.typeId);
    const regularisations = (request.regularisations || []).concat([{
      date: new Date().toISOString(),
      ancienType: ancienType ? ancienType.nom : '—',
      ancienneDateDebut: request.dateDebut,
      ancienneDateFin: request.dateFin,
      motif: motif || ''
    }]);
    list[index] = Object.assign({}, request, {
      typeId, dateDebut, dateFin, demiJournee: demi,
      nbJours,
      regularisations,
      dateModification: new Date().toISOString()
    });
    this.saveLeaveRequests(list);
    this.logAudit('Modification', 'Régularisation congé', `${employee.prenom} ${employee.nom} · ${ancienType ? ancienType.nom : '—'} → ${type.nom} · ${formatDate(dateDebut)}${dateDebut !== dateFin ? ' au ' + formatDate(dateFin) : ''}`);
    return { success: true, request: list[index] };
  },

  /** Déplace des demandes vers un autre type (retour du 18/11/2026) : chaque demande garde son historique (une ligne de régularisation indique l'ancien type).
   * Les contrôles (salarié concerné, droits, doublons) sont faits en amont par planifierDeplacementDemandes (app.js). nbJours n'est recalculé que si l'unité de
   * décompte (jours ouvrés / ouvrables) diffère entre les deux types. */
  deplacerDemandesVersType(ids, cibleId) {
    const cible = this.getLeaveTypeById(cibleId);
    if (!cible) return { success: false, error: 'Type d\'arrivée introuvable.' };
    const aDeplacer = new Set(ids);
    const list = this.getLeaveRequests();
    const maintenant = new Date().toISOString();
    let deplacees = 0;
    const suivant = list.map(r => {
      if (!aDeplacer.has(r.id) || r.typeId === cible.id) return r;
      const ancien = this.getLeaveTypeById(r.typeId);
      deplacees++;
      const employee = this.getEmployeeById(r.employeeId);
      let nbJours = r.nbJours;
      if (ancien && employee && (ancien.uniteDecompte || 'ouvres') !== (cible.uniteDecompte || 'ouvres')) {
        const recalcule = computeWorkingDays(r.dateDebut, r.dateFin, Boolean(r.demiJournee), employee, this.getSettings(), cible.uniteDecompte, r.demiJourneeDebut, r.demiJourneeFin);
        if (recalcule > 0) nbJours = recalcule;
      }
      const regularisations = (r.regularisations || []).concat([{ date: maintenant, ancienType: ancien ? ancien.nom : '—', ancienneDateDebut: r.dateDebut, ancienneDateFin: r.dateFin, motif: 'Déplacée vers « ' + cible.nom + ' »' }]);
      return Object.assign({}, r, { typeId: cible.id, nbJours, regularisations, dateModification: maintenant });
    });
    if (!deplacees) return { success: false, error: 'Aucune demande à déplacer.' };
    this.saveLeaveRequests(suivant);
    this.logAudit('Modification', 'Demandes déplacées vers un autre type', deplacees + ' demande(s) vers ' + cible.nom);
    return { success: true, deplacees };
  },

  /** Ajustement manuel du compteur d'un salarié pour un type de congé donné (§ MODIFIER_COMPTEURS) —
   * s'ajoute (ou se retranche, si négatif) au calcul automatique dans getLeaveBalance(). Remplace la
   * valeur précédente pour ce type (pas un cumul) : le formulaire affiche toujours l'ajustement courant. */
  ajusterCompteurConge(employeeId, typeId, montant, motif) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    const type = this.getLeaveTypeById(typeId);
    if (!type) return { success: false, error: 'Type de congé introuvable.' };
    const value = Number(montant);
    if (!Number.isFinite(value)) {
      return { success: false, error: 'Le montant doit être un nombre.' };
    }
    const compteurs = Object.assign({}, employee.compteurs, { [typeId]: value });
    this.updateEmployee(employeeId, { compteurs });
    this.logAudit('Modification', 'Compteur congé', `${employee.prenom} ${employee.nom} · ${type.nom} · ajustement ${value >= 0 ? '+' : ''}${formatNumberFR(value)} j${motif ? ' · ' + motif : ''}`);
    return { success: true };
  },

  /** Correction manuelle du nombre de tickets restaurant d'un salarié pour un mois donné
   * (§ CORRIGER_TICKETS_RESTAURANT) — remplace la correction précédente pour ce mois (pas un cumul). */
  ajusterTicketsRestaurant(employeeId, year, month, delta, motif) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    const value = Number(delta);
    if (!Number.isInteger(value)) {
      return { success: false, error: 'La correction doit être un nombre entier de tickets.' };
    }
    const ticketsAjustements = Object.assign({}, employee.ticketsAjustements, { [ticketsMonthKey(year, month)]: value });
    this.updateEmployee(employeeId, { ticketsAjustements });
    this.logAudit('Modification', 'Tickets restaurant', `${employee.prenom} ${employee.nom} · ${ticketsMonthKey(year, month)} · correction ${value >= 0 ? '+' : ''}${value}${motif ? ' · ' + motif : ''}`);
    return { success: true };
  },

  /** Demande n° 23 du 20/11/2026 : décision du RH sur une proposition de correction du pointage. `decision` : 'validee' (telle quelle), 'modifiee' (autre nombre) ou 'refusee'.
   * Ne s'applique jamais seule : la correction validée s'ajoute au nombre de tickets du mois cible (voir calculateTicketsRestaurant). L'écart examiné n'est plus reproposé. */
  traiterRegularisationTickets(employeeId, cleSource, { decision, delta, ecart, moisCible, auteurId }) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    if (!['validee', 'modifiee', 'refusee'].includes(decision)) return { success: false, error: 'Décision inconnue.' };
    const ecartExamine = Number(ecart);
    if (!Number.isInteger(ecartExamine) || ecartExamine === 0) return { success: false, error: 'Écart invalide.' };
    const correction = decision === 'refusee' ? 0 : Number(delta);
    if (!Number.isInteger(correction) || Math.abs(correction) > 100) return { success: false, error: 'La correction doit être un nombre entier de tickets.' };
    if (decision !== 'refusee' && correction === 0) return { success: false, error: 'Une correction de 0 ticket revient à refuser : utilisez « Refuser ».' };
    if (decision !== 'refusee' && !/^\d{4}-\d{2}$/.test(String(moisCible || ''))) return { success: false, error: 'Mois d\'application invalide.' };
    const entree = { id: generateId('regul'), source: cleSource, ecartTraite: ecartExamine, delta: correction, appliqueAuMois: decision === 'refusee' ? null : moisCible, decision, par: auteurId || null, le: new Date().toISOString() };
    this.updateEmployee(employeeId, { ticketsRegularisations: [...(employee.ticketsRegularisations || []), entree] });
    this.logAudit('Modification', 'Tickets restaurant', `${employee.prenom} ${employee.nom} · ${cleSource} · pointage ${decision === 'refusee' ? 'refusé' : decision === 'modifiee' ? 'corrigé' : 'validé'}`,
      decision === 'refusee' ? `écart de ${ecartExamine >= 0 ? '+' : ''}${ecartExamine} non appliqué` : `${correction >= 0 ? '+' : ''}${correction} ticket(s) appliqué(s) à ${moisCible}`);
    return { success: true };
  },

  /** Demande n° 23 : mois commandé hors de Nexus — le RH saisit le nombre de tickets distribués pour que ce mois entre aussi dans le pointage. */
  saisirCommandeTicketsMois(employeeId, cleMois, nombre) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    const n = Number(nombre);
    if (!/^\d{4}-\d{2}$/.test(String(cleMois || '')) || !Number.isInteger(n) || n < 0 || n > 400) return { success: false, error: 'Nombre de tickets invalide.' };
    this.updateEmployee(employeeId, { ticketsCommandesEnregistrees: Object.assign({}, employee.ticketsCommandesEnregistrees, { [cleMois]: n }) });
    this.logAudit('Modification', 'Tickets restaurant', `${employee.prenom} ${employee.nom} · ${cleMois}`, `tickets distribués saisis : ${n}`);
    return { success: true };
  },

  /** Demande n° 23 : saisie groupée des tickets distribués pour un mois commandé hors de Nexus. `valeurs` : { employeeId: nombre }. Une seule écriture et une seule ligne de journal. */
  saisirCommandesTicketsMois(cleMois, valeurs) {
    if (!/^\d{4}-\d{2}$/.test(String(cleMois || ''))) return { success: false, error: 'Mois invalide.' };
    const entrees = Object.entries(valeurs || {});
    if (!entrees.length) return { success: false, error: 'Saisissez au moins un nombre de tickets.' };
    if (entrees.some(([, n]) => !Number.isInteger(n) || n < 0 || n > 400)) return { success: false, error: 'Chaque nombre de tickets doit être un entier entre 0 et 400.' };
    const ids = new Set(entrees.map(([id]) => id));
    const misesAJour = this.getEmployees().map(e => ids.has(e.id)
      ? Object.assign({}, e, { ticketsCommandesEnregistrees: Object.assign({}, e.ticketsCommandesEnregistrees, { [cleMois]: valeurs[e.id] }) })
      : e);
    this.saveEmployees(misesAJour);
    this.logAudit('Modification', 'Tickets restaurant', cleMois, `tickets distribués saisis pour ${entrees.length} salarié(s)`);
    return { success: true, nombre: entrees.length };
  },

  /** §retour Betty du 14/09/2026 (Tickets restaurant point 3) : snapshot du nombre de titres
   * calculé pour CHAQUE salarié à l'instant où le fichier de commande est généré — voir
   * calculerEcartRegularisationTickets, qui compare ce nombre au calcul refait plus tard pour
   * proposer une régularisation automatique si une absence a été déclarée après coup. */
  enregistrerCommandeTickets(year, month, leaveRequests, teleworkRequests) {
    const settings = this.getSettings();
    const monthKey = ticketsMonthKey(year, month);
    const employees = this.getEmployees();
    const misesAJour = employees.map(employee => {
      const result = calculateTicketsRestaurant(employee, year, month, leaveRequests, teleworkRequests, settings);
      return Object.assign({}, employee, {
        ticketsCommandesEnregistrees: Object.assign({}, employee.ticketsCommandesEnregistrees, { [monthKey]: result.nbTickets })
      });
    });
    this.saveEmployees(misesAJour);
    // Écriture directe des réglages (pas saveSettings) : pour ne pas ajouter une fausse ligne « Modification Paramètres » au journal.
    const company = this.getCurrentCompany();
    // L'instant exact de la commande est gardé en plus de la date : il permet au pointage de distinguer une absence déposée AVANT la commande (déjà décomptée) d'une absence déposée APRÈS le même jour.
    company.settings = Object.assign({}, this.getSettings(), {
      ticketsCommandesDates: Object.assign({}, this.getSettings().ticketsCommandesDates, { [monthKey]: toISODate(new Date()) }),
      ticketsCommandesInstants: Object.assign({}, this.getSettings().ticketsCommandesInstants, { [monthKey]: new Date().toISOString() })
    });
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushSettings(company.id, company.settings), { kind: 'blob', blob: 'settings', companyId: company.id });
    this.logAudit('Export', 'Fichier de commande tickets restaurant', monthKey);
  },

  /** Sprint SIRH premium §6 : "Variables" du récapitulatif de Préparation de paie (primes, heures
   * supplémentaires...) — aucun module dédié n'existe pour les calculer automatiquement, saisie
   * manuelle par mois, même principe que ajusterTicketsRestaurant ci-dessus (remplace la valeur du
   * mois, pas un cumul). */
  ajusterVariablesPaie(employeeId, year, month, montant, motif) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    const value = Number(montant);
    if (!Number.isFinite(value)) {
      return { success: false, error: 'Le montant doit être un nombre.' };
    }
    const variablesPaie = Object.assign({}, employee.variablesPaie, { [ticketsMonthKey(year, month)]: value });
    this.updateEmployee(employeeId, { variablesPaie });
    this.logAudit('Modification', 'Variables de paie', `${employee.prenom} ${employee.nom} · ${ticketsMonthKey(year, month)} · ${formatCurrencyFR(value)}${motif ? ' · ' + motif : ''}`);
    return { success: true };
  },

  /** Heures supplémentaires du mois — même principe que ajusterVariablesPaie ci-dessus (remplace la
   * valeur du mois, pas un cumul) : aucun module de pointage n'existe dans l'app pour les détecter
   * automatiquement, saisie manuelle par le service RH/paie. */
  ajusterHeuresSupplementaires(employeeId, year, month, heures, motif) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    const value = Number(heures);
    if (!Number.isFinite(value) || value < 0) {
      return { success: false, error: 'Le nombre d\'heures doit être un nombre positif ou nul.' };
    }
    const heuresSupplementaires = Object.assign({}, employee.heuresSupplementaires, { [ticketsMonthKey(year, month)]: value });
    this.updateEmployee(employeeId, { heuresSupplementaires });
    this.logAudit('Modification', 'Heures supplémentaires', `${employee.prenom} ${employee.nom} · ${ticketsMonthKey(year, month)} · ${formatNumberFR(value)} h${motif ? ' · ' + motif : ''}`);
    return { success: true };
  },

  /** §retour QA du 26/08/2026 (point 7.21) : heures de repos compensateur PRISES ce mois — même
   * principe que ajusterHeuresSupplementaires ci-dessus (remplace la valeur du mois, pas un cumul).
   * Aucune vérification que ça ne dépasse pas le solde disponible : comme le reste de ce module
   * (saisie manuelle, pas de moteur de paie), c'est à RH de vérifier le solde affiché
   * (getReposCompensateurSolde, app.js) avant de saisir — imposer un plafond ici supposerait que le
   * taux de conversion configuré est le bon, ce que l'app ne peut jamais garantir. */
  ajusterReposCompensateurPris(employeeId, year, month, heures, motif) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    const value = Number(heures);
    if (!Number.isFinite(value) || value < 0) {
      return { success: false, error: 'Le nombre d\'heures doit être un nombre positif ou nul.' };
    }
    const reposCompensateurPris = Object.assign({}, employee.reposCompensateurPris, { [ticketsMonthKey(year, month)]: value });
    this.updateEmployee(employeeId, { reposCompensateurPris });
    this.logAudit('Modification', 'Repos compensateur pris', `${employee.prenom} ${employee.nom} · ${ticketsMonthKey(year, month)} · ${formatNumberFR(value)} h${motif ? ' · ' + motif : ''}`);
    return { success: true };
  },

  /** Auto-service limité (§ MODIFIER_PROPRES_COORDONNEES) : seuls téléphone/adresse sont modifiables
   * par ce chemin — signature explicite (pas un patch générique) pour qu'il soit structurellement
   * impossible d'y glisser un autre champ (poste, contrat, salaire...) par erreur plus tard. */
  majPropresCoordonnees(employeeId, { telephone, rue, codePostal, ville }) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    this.updateEmployee(employeeId, {
      telephone: telephone || '',
      adresse: { rue: rue || '', codePostal: codePostal || '', ville: ville || '' }
    });
    this.logAudit('Modification', 'Coordonnées', `${employee.prenom} ${employee.nom} (auto-modification)`);
    return { success: true };
  },

  /** §retour Betty du 10/09/2026 ("dans les paramètres on puisse changer la photo de profil") :
   * auto-service ouvert à TOUT rôle (Paramètres > Mon compte, voir renderParametresMonCompte,
   * accessible même à un salarié) — même philosophie que majPropresCoordonnees juste au-dessus
   * (signature étroite : seulement le chemin déjà téléversé, jamais un patch générique). L'upload
   * lui-même (vers le bucket privé "employee-photos", voir 0046_employee_photos_private.sql) est
   * fait par employeeRepository.uploadMyPhoto AVANT d'appeler cette méthode, qui ne fait
   * qu'enregistrer le chemin obtenu (résolu en URL signée à l'affichage, jamais stocké comme URL). */
  /** Carrière hors entreprise saisie par le salarié lui-même (Ma retraite) : réservé à SA propre fiche, seule liste acceptée (jamais un patch
   * générique), chaque période revalidée. */
  majMaCarriereExterne(employeeId, periodes) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    if (this._currentEmployeeId !== employeeId) return { success: false, error: 'Vous ne pouvez modifier que votre propre carrière.' };
    if (!Array.isArray(periodes) || periodes.length > 100) return { success: false, error: 'Liste de périodes invalide.' };
    const propres = [];
    for (const p of periodes) {
      const controle = validerPeriodeCarriere(p, new Date());
      if (!controle.ok) return { success: false, error: controle.error };
      propres.push(controle.periode);
    }
    this.updateEmployee(employeeId, { carriereExterne: propres });
    this.logAudit('Modification', 'Carrière hors entreprise', employee.prenom + ' ' + employee.nom + ' (auto-modification)');
    return { success: true };
  },

  majMaPhoto(employeeId, photoPath) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    this.updateEmployee(employeeId, { photo: photoPath });
    this.logAudit('Modification', 'Photo de profil', `${employee.prenom} ${employee.nom} (auto-modification)`);
    return { success: true };
  },

  /** § GERER_UTILISATEURS : débloque un compte verrouillé (5 tentatives échouées, cf. login()) sans
   * changer son mot de passe — utile quand le salarié se souvient de son mot de passe mais a été
   * bloqué par erreur (ex. faute de frappe répétée). */
  deverrouillerCompte(employeeId) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    this.updateEmployee(employeeId, { verrouille: false, tentativesEchouees: 0 });
    this.logAudit('Modification', 'Compte', `${employee.prenom} ${employee.nom} (déverrouillé)`);
    return { success: true };
  },

  /** § GERER_UTILISATEURS : crée le compte de connexion Supabase Auth d'un salarié qui n'en a
   * encore aucun (voir supabase/functions/manage-employee-account/index.ts) — remplace l'ancien
   * parcours d'auto-inscription "Créer un compte" (retiré, migration 0014). Mot de passe temporaire
   * généré côté serveur, renvoyé une seule fois pour être transmis au salarié par un autre canal. */
  async creerCompteConnexion(employeeId) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    const result = await window.SupabaseSync.manageEmployeeAccount('create', employeeId);
    if (!result.success) return result;
    const company = await hydrateCurrentCompanyWithMigrations();
    if (company) this._companiesCache = [company];
    this.logAudit('Création', 'Compte de connexion', `${employee.prenom} ${employee.nom}`);
    return { success: true, password: result.password };
  },

  /** § GERER_UTILISATEURS : un RH/Propriétaire impose un nouveau mot de passe sans connaître l'ancien
   * (contrairement à changePassword, en libre-service) — appelle réellement Supabase Auth (voir
   * manage-employee-account/index.ts), contrairement à l'ancienne version qui n'écrivait que dans un
   * champ local (`motDePasse`) devenu sans effet depuis la migration vers Supabase Auth. */
  async forcerNouveauMotDePasse(employeeId, newPassword) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    if (!newPassword || newPassword.length < 6) {
      return { success: false, error: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' };
    }
    const result = await window.SupabaseSync.manageEmployeeAccount('reset', employeeId, newPassword);
    if (!result.success) return result;
    const company = await hydrateCurrentCompanyWithMigrations();
    if (company) this._companiesCache = [company];
    this.logAudit('Modification', 'Mot de passe', `${employee.prenom} ${employee.nom} (réinitialisé par un administrateur)`);
    return { success: true };
  },

  /** § GERER_UTILISATEURS : change le rôle d'un salarié existant (Salarié/Manager/RH/Comptabilité)
   * — jamais sur sa propre fiche (séparation des tâches, même principe que partout ailleurs dans
   * l'app : on ne s'accorde pas soi-même un droit).
   *
   * §correctif audit du 23/08/2026 (§5) : le rôle Propriétaire (ex-Directeur) ne se touche plus du
   * tout par ce chemin générique, ni pour l'attribuer ni pour le retirer — la policy serveur
   * (guard_employee_role_change, migration 0033) le refuse désormais dans tous les cas hors
   * transfert explicite. Voir DB.transferProprietaire ci-dessous, seul chemin valide. */
  changerRoleSalarie(employeeId, newRole, actingUserId) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return { success: false, error: 'Salarié introuvable.' };
    if (employeeId === actingUserId) return { success: false, error: 'Vous ne pouvez pas changer votre propre rôle.' };
    if (!Object.values(ROLES).includes(newRole)) return { success: false, error: 'Rôle invalide.' };
    if (newRole === employee.role) return { success: false, error: 'Ce salarié a déjà ce rôle.' };
    if (newRole === ROLES.PROPRIETAIRE || employee.role === ROLES.PROPRIETAIRE) {
      return { success: false, error: 'Le rôle Propriétaire se transfère depuis "Transférer la propriété", pas depuis ce formulaire.' };
    }

    const ancienRole = employee.role;
    this.updateEmployee(employeeId, { role: newRole });
    this.logAudit('Modification', 'Rôle', `${employee.prenom} ${employee.nom} : ${ROLE_LABELS[ancienRole]} → ${ROLE_LABELS[newRole]}`);
    return { success: true };
  },

  /** Transfert de propriété (§5) : seul le Propriétaire actuel peut l'appeler. nouveauRoleAncien
   * est le rôle que L'ACTUEL Propriétaire prendra une fois le transfert effectué (jamais un rôle
   * "Directeur" décoratif implicite — il choisit explicitement). Toute la logique de garde
   * (unicité, self-service, dernier Propriétaire) vit côté serveur (transfer_proprietaire,
   * migration 0033) : ce wrapper ne fait qu'appeler la vraie fonction et rafraîchir le cache local. */
  async transferProprietaire(newProprietaireId, nouveauRoleAncien) {
    const result = await window.SupabaseSync.transferProprietaire(newProprietaireId, nouveauRoleAncien);
    if (!result.success) return result;
    const company = await hydrateCurrentCompanyWithMigrations();
    if (company) {
      this._companiesCache = [company];
      this._currentEmployeeId = company._currentEmployeeId || this._currentEmployeeId;
    }
    return { success: true };
  },

  /** §correctif audit du 23/08/2026 (§7.19) : jeton de MON PROPRE abonnement calendrier — jamais
   * mis en cache localement (contrairement au reste de DB._companiesCache), toujours redemandé au
   * serveur : c'est un secret, pas une donnée d'affichage habituelle. */
  async getIcalToken(scope) {
    return window.SupabaseSync.getOrCreateIcalToken(scope);
  },

  async regenerateIcalToken(scope) {
    return window.SupabaseSync.regenerateIcalToken(scope);
  },

  // ---- Demandes de télétravail ----

  getTeleworkRequests() {
    return this.getCurrentCompany().teleworkRequests.slice().sort((a, b) => new Date(b.dateCreation) - new Date(a.dateCreation));
  },

  saveTeleworkRequests(list) {
    const company = this.getCurrentCompany();
    const previous = company.teleworkRequests;
    company.teleworkRequests = list;
    this.saveCurrentCompany(company);
    const added = list.filter(r => !r._redacted && !previous.some(p => p.id === r.id));
    const modified = list.filter(r => {
      if (r._redacted) return false;
      const old = previous.find(p => p.id === r.id);
      return old && JSON.stringify(old) !== JSON.stringify(r);
    });
    const removedIds = previous.filter(p => !p._redacted && !list.some(r => r.id === p.id)).map(p => p.id);
    if (added.length || modified.length) this._pushInBackground(window.SupabaseSync.pushTeleworkRequests({ added, modified }, company.id),
      { kind: 'idClassified', table: 'telework_requests', companyId: company.id, insertIds: added.map(r => r.id), updateIds: modified.map(r => r.id) });
    removedIds.forEach(id => this._pushInBackground(window.SupabaseSync.deleteRow('telework_requests', id, company.id),
      { kind: 'delete', table: 'telework_requests', companyId: company.id, id }));
  },

  getTeleworkRequestById(id) {
    return this.getTeleworkRequests().find(r => r.id === id) || null;
  },

  getTeleworkRequestsForEmployee(employeeId) {
    return this.getTeleworkRequests().filter(r => r.employeeId === employeeId);
  },

  async addTeleworkRequest(data) {
    const list = this.getTeleworkRequests();
    const now = new Date().toISOString();
    const rawWorkflow = this.getSettings().workflowTeletravail || [];
    const { workflow, escalated } = await resolveWorkflowWithFallback(data.employeeId, rawWorkflow, 'absence');
    const request = Object.assign(makeEmptyTeleworkRequest(), data, {
      id: generateId('tt'),
      workflow,
      etapeIndex: computeInitialWorkflowStep(workflow),
      statut: computeInitialWorkflowStatus(workflow) || 'Validé',
      historique: [{ date: now, action: 'Demande créée' }],
      dateCreation: now,
      dateModification: now
    });
    list.push(request);
    this.saveTeleworkRequests(list);
    const employee = this.getEmployeeById(request.employeeId);
    this.logAudit('Création', 'Demande de télétravail', employee ? `${employee.prenom} ${employee.nom}` : '—');
    if (request.statut === 'En attente' && employee) {
      window.SupabaseSync.notifySlack('💻', 'Nouvelle demande de télétravail', `${employee.prenom} ${employee.nom}`).catch(() => {});
      notifyValidatorsByEmailForNewRequest(request.id, 'teletravail');
    }
    // §correctif audit du 23/08/2026 (2.3), même mécanisme que addLeaveRequest ci-dessus.
    if (escalated) return Object.assign({}, request, { workflowEscalated: true });
    return request;
  },

  updateTeleworkRequest(id, patch) {
    const list = this.getTeleworkRequests();
    const index = list.findIndex(r => r.id === id);
    if (index === -1) return null;
    list[index] = Object.assign({}, list[index], patch, { dateModification: new Date().toISOString() });
    this.saveTeleworkRequests(list);
    return list[index];
  },

  // ---- Notes de frais ----

  getExpenses() {
    return this.getCurrentCompany().expenses.slice().sort((a, b) => new Date(b.dateCreation) - new Date(a.dateCreation));
  },

  saveExpenses(list) {
    const company = this.getCurrentCompany();
    const previous = company.expenses;
    company.expenses = list;
    this.saveCurrentCompany(company);
    const added = list.filter(e => !previous.some(p => p.id === e.id));
    const modified = list.filter(e => {
      const old = previous.find(p => p.id === e.id);
      return old && JSON.stringify(old) !== JSON.stringify(e);
    });
    const removedIds = previous.filter(p => !list.some(e => e.id === p.id)).map(p => p.id);
    if (added.length || modified.length) this._pushInBackground(window.SupabaseSync.pushExpenses({ added, modified }, company.id),
      { kind: 'idClassified', table: 'expenses', companyId: company.id, insertIds: added.map(e => e.id), updateIds: modified.map(e => e.id) });
    removedIds.forEach(id => this._pushInBackground(window.SupabaseSync.deleteRow('expenses', id, company.id),
      { kind: 'delete', table: 'expenses', companyId: company.id, id }));
  },

  getExpenseById(id) {
    return this.getExpenses().find(n => n.id === id) || null;
  },

  getExpensesForEmployee(employeeId) {
    return this.getExpenses().filter(n => n.employeeId === employeeId);
  },

  // ---- Dossiers de notes de frais (§retour Betty du 14/09/2026, point 5, "note de frais groupée") ----

  getExpenseDossiers() {
    return (this.getCurrentCompany().expenseDossiers || []).slice();
  },

  saveExpenseDossiers(list) {
    const company = this.getCurrentCompany();
    company.expenseDossiers = list;
    this.saveCurrentCompany(company);
    this._pushCompanyDataBlob(company);
  },

  getExpenseDossierById(id) {
    return this.getExpenseDossiers().find(d => d.id === id) || null;
  },

  /** Regroupe des notes DÉJÀ EXISTANTES (jamais une création) sous un même dossier/motif — un
   * déplacement professionnel donne le train, deux repas, une nuit d'hôtel, un taxi : cinq notes
   * indépendantes jusqu'ici, validées désormais en une fois (voir validerDossierFrais/
   * refuserDossierFrais). Toutes les notes doivent appartenir au MÊME salarié — un dossier mélangeant
   * plusieurs salariés n'aurait aucun sens (une seule chaîne de validation, un seul "motif"). */
  creerDossierFrais(employeeId, motif, expenseIds) {
    if (!motif || !motif.trim()) return { success: false, error: 'Indiquez un motif pour ce dossier.' };
    if (!expenseIds || expenseIds.length < 2) return { success: false, error: 'Sélectionnez au moins deux notes à regrouper.' };
    const expenses = this.getExpenses().filter(e => expenseIds.includes(e.id));
    if (expenses.length !== expenseIds.length) return { success: false, error: 'Une note sélectionnée n\'est plus disponible.' };
    if (expenses.some(e => e.employeeId !== employeeId)) return { success: false, error: 'Un dossier ne peut regrouper que les notes d\'un même salarié.' };
    if (expenses.some(e => e.dossierId)) return { success: false, error: 'Une note sélectionnée appartient déjà à un autre dossier.' };

    const dossier = { id: generateId('dossier'), employeeId, motif: motif.trim(), dateCreation: new Date().toISOString() };
    this.saveExpenseDossiers([...this.getExpenseDossiers(), dossier]);
    const list = this.getExpenses().map(e => expenseIds.includes(e.id) ? Object.assign({}, e, { dossierId: dossier.id }) : e);
    this.saveExpenses(list);
    this.logAudit('Création', 'Dossier de frais', `${motif.trim()} (${expenseIds.length} notes)`);
    return { success: true, dossier };
  },

  // ---- Rapprochement bancaire (§retour Betty du 14/09/2026, Notes de frais point 2) : import
  // MANUEL d'un relevé (fichier CSV téléchargé depuis l'espace bancaire de l'entreprise) plutôt
  // qu'un flux automatique (Bridge/Budget Insight — un compte tiers et un abonnement en plus,
  // explicitement écartés) : même bénéfice utile (repérer un remboursement jamais parti, ou un
  // montant qui ne correspond pas), sans compte externe ni coût récurrent supplémentaire. ----

  getRelevesBancaires() {
    return (this.getCurrentCompany().relevesBancaires || []).slice();
  },

  saveRelevesBancaires(list) {
    const company = this.getCurrentCompany();
    company.relevesBancaires = list;
    this.saveCurrentCompany(company);
    this._pushCompanyDataBlob(company);
  },

  /** Accepte ';' ou ',' comme séparateur (les deux existent selon la banque/le tableur d'export) et
   * ',' ou '.' comme séparateur décimal. Une ligne qui ne se parse pas (souvent l'en-tête du
   * fichier) est silencieusement ignorée plutôt que de faire échouer tout l'import pour ça —
   * comptée séparément pour rester honnête sur ce qui a été traité. Déduplique sur (date, libellé,
   * montant) EXACTS : réimporter le même fichier (courant si le mois précédent a déjà été traité)
   * n'ajoute jamais de doublon. */
  importerReleveBancaire(csvText) {
    const lignes = (csvText || '').split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const existantes = this.getRelevesBancaires();
    const clesExistantes = new Set(existantes.map(l => `${l.date}|${l.libelle}|${l.montant}`));
    const nouvelles = [];
    let ignorees = 0;
    lignes.forEach(ligne => {
      const delimiteur = ligne.includes(';') ? ';' : ',';
      const parts = ligne.split(delimiteur);
      if (parts.length < 3) { ignorees++; return; }
      // Guillemets des CSV de banque retirés ; montant lu « à la française » (1 234,56 ou 1.234,56) par parseMontantFR : l'ancien calcul lisait « 1.234,56 » comme 1,234.
      const [datePart, libellePart, montantPart] = parts.map(p => String(p).trim().replace(/^"|"$/g, '').trim());
      const lu = parseMontantFR(montantPart);
      const montant = lu === null ? NaN : Math.abs(lu);
      const date = normaliserDateReleve((datePart || '').trim());
      if (!date || !Number.isFinite(montant) || montant <= 0) { ignorees++; return; }
      const cle = `${date}|${(libellePart || '').trim()}|${montant}`;
      if (clesExistantes.has(cle)) { ignorees++; return; }
      clesExistantes.add(cle);
      nouvelles.push(Object.assign(makeEmptyReleveLigne(), {
        id: generateId('releve'), date, libelle: (libellePart || '').trim(), montant,
        dateImport: new Date().toISOString()
      }));
    });
    if (nouvelles.length) this.saveRelevesBancaires([...existantes, ...nouvelles]);
    this.logAudit('Import', 'Relevé bancaire', `${nouvelles.length} ligne(s) importée(s)${ignorees ? `, ${ignorees} ignorée(s)` : ''}`);
    return { success: true, ajoutees: nouvelles.length, ignorees };
  },

  /** Un montant identique (± 1 centime) et une date à moins de 10 jours d'écart suffisent à
   * proposer un rapprochement — mais seulement s'il y a UNE SEULE note candidate : deux notes au
   * même montant le même mois (ex. deux taxis à 12,50 €) restent délibérément laissées à un
   * rapprochement manuel plutôt que de risquer d'associer la mauvaise. */
  rapprocherAutomatiquement() {
    const releves = this.getRelevesBancaires();
    const expenses = this.getExpenses().filter(n => n.statut === 'Remboursé' || n.statut === 'En attente');
    const dejaRapprochees = new Set(releves.filter(l => l.expenseId).map(l => l.expenseId));
    let rapprochees = 0;
    releves.forEach(ligne => {
      if (ligne.statut === 'rapproche') return;
      const candidates = expenses.filter(n =>
        !dejaRapprochees.has(n.id) &&
        Math.abs(n.montantTTC - ligne.montant) < 0.01 &&
        Math.abs((new Date(ligne.date) - new Date(n.date)) / 86400000) <= 10
      );
      if (candidates.length === 1) {
        ligne.statut = 'rapproche';
        ligne.expenseId = candidates[0].id;
        dejaRapprochees.add(candidates[0].id);
        rapprochees++;
      }
    });
    if (rapprochees) this.saveRelevesBancaires(releves);
    this.logAudit('Rapprochement', 'Relevé bancaire', `${rapprochees} ligne(s) rapprochée(s) automatiquement`);
    return { success: true, rapprochees };
  },

  rapprocherManuellement(ligneId, expenseId) {
    const releves = this.getRelevesBancaires();
    const ligne = releves.find(l => l.id === ligneId);
    if (!ligne) return { success: false, error: 'Ligne introuvable.' };
    if (ligne.statut === 'rapproche') return { success: false, error: 'Cette ligne est déjà rapprochée.' };
    if (!expenseId) return { success: false, error: 'Choisissez une note de frais.' };
    // §correctif audit du 16/09/2026 : contrairement à rapprocherAutomatiquement (qui suit un Set
    // dejaRapprochees pendant SA propre passe), rien n'empêchait jusqu'ici de rapprocher manuellement
    // la MÊME note de frais à deux lignes de relevé différentes (deux choix successifs, ou deux
    // onglets) — double comptage silencieux.
    if (releves.some(l => l.statut === 'rapproche' && l.expenseId === expenseId)) {
      return { success: false, error: 'Cette note de frais est déjà rapprochée à une autre ligne du relevé.' };
    }
    ligne.statut = 'rapproche';
    ligne.expenseId = expenseId;
    this.saveRelevesBancaires(releves);
    return { success: true };
  },

  annulerRapprochement(ligneId) {
    const releves = this.getRelevesBancaires();
    const ligne = releves.find(l => l.id === ligneId);
    if (!ligne) return { success: false, error: 'Ligne introuvable.' };
    ligne.statut = 'non_rapproche';
    ligne.expenseId = null;
    this.saveRelevesBancaires(releves);
    return { success: true };
  },

  supprimerLigneReleve(ligneId) {
    this.saveRelevesBancaires(this.getRelevesBancaires().filter(l => l.id !== ligneId));
    return { success: true };
  },

  async addExpense(data) {
    const list = this.getExpenses();
    const now = new Date().toISOString();
    const rawWorkflow = this.getSettings().workflowFrais || [];
    const { workflow, escalated } = await resolveWorkflowWithFallback(data.employeeId, rawWorkflow, 'frais');
    const expense = Object.assign(makeEmptyExpense(), data, {
      id: generateId('nf'),
      workflow,
      etapeIndex: computeInitialWorkflowStep(workflow),
      statut: computeInitialWorkflowStatus(workflow) || 'Remboursé',
      historique: [{ date: now, action: 'Note créée' }],
      dateCreation: now,
      dateModification: now
    });
    list.push(expense);
    this.saveExpenses(list);
    const employee = this.getEmployeeById(expense.employeeId);
    this.logAudit('Création', 'Note de frais', `${employee ? employee.prenom + ' ' + employee.nom : '—'} · ${expense.categorie}`);
    if (expense.statut === 'En attente' && employee) {
      window.SupabaseSync.notifySlack('🧾', 'Nouvelle note de frais', `${employee.prenom} ${employee.nom} · ${expense.libelle || expense.categorie}`).catch(() => {});
      notifyValidatorsByEmailForNewRequest(expense.id, 'frais');
    }
    // §correctif audit du 23/08/2026 (2.3), même mécanisme que addLeaveRequest ci-dessus.
    if (escalated) return Object.assign({}, expense, { workflowEscalated: true });
    return expense;
  },

  updateExpense(id, patch) {
    const list = this.getExpenses();
    const index = list.findIndex(n => n.id === id);
    if (index === -1) return null;
    if (patch && patch.statut !== undefined && !transitionNoteFraisAutorisee(list[index].statut, patch.statut)) {
      throw new Error('Transition de statut non autorisée pour une note de frais : ' + list[index].statut + ' vers ' + patch.statut + '.');
    }
    list[index] = Object.assign({}, list[index], patch, { dateModification: new Date().toISOString() });
    this.saveExpenses(list);
    return list[index];
  },

  /** Voir recalculerIndemnitesKilometriquesAnnee pour le calcul — persiste les montants ajustés et
   * journalise l'opération globalement (une seule entrée d'audit pour tout l'ajustement, pas une
   * par note touchée). `annee` : année civile (string 'YYYY') de la note qui vient d'être refusée/
   * annulée — jamais l'année en cours, une note peut être refusée bien après l'année du trajet. */
  recalculerIndemnitesKilometriques(employeeId, annee) {
    const list = this.getExpenses();
    const misesAJour = recalculerIndemnitesKilometriquesAnnee(employeeId, annee, list, this.getSettings());
    if (!misesAJour.length) return;
    misesAJour.forEach(({ id, montantTTC }) => {
      const index = list.findIndex(e => e.id === id);
      if (index !== -1) list[index] = Object.assign({}, list[index], { montantTTC, dateModification: new Date().toISOString() });
    });
    this.saveExpenses(list);
    const employee = this.getEmployeeById(employeeId);
    this.logAudit('Modification', 'Note de frais',
      `Recalcul du barème kilométrique (${misesAJour.length} note${misesAJour.length > 1 ? 's' : ''} ajustée${misesAJour.length > 1 ? 's' : ''}, ${annee}) suite à un refus/une annulation${employee ? ' · ' + employee.prenom + ' ' + employee.nom : ''}`);
  },

  // ---- Sprint SIRH premium §10 : brouillons de demandes (congé/absence, télétravail, note de
  // frais) — `company.brouillons` ajouté après le lancement initial, lu défensivement (`|| []`,
  // même principe que `documents`) plutôt que migré, aucune entreprise existante n'en a besoin
  // avant la première sauvegarde d'un brouillon. `ownerId` = qui a commencé la saisie (pas
  // forcément `champs.employeeId` : un manager peut brouillonner une demande pour un tiers) — sert
  // à scoper "Mes brouillons" à la bonne personne.

  getBrouillons() {
    return (this.getCurrentCompany().brouillons || []).slice().sort((a, b) => new Date(b.dateModification) - new Date(a.dateModification));
  },

  saveBrouillons(list) {
    const company = this.getCurrentCompany();
    company.brouillons = list;
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushDrafts(list, company.id), { kind: 'fullResync', table: 'drafts', companyId: company.id });
  },

  getBrouillonById(id) {
    return this.getBrouillons().find(b => b.id === id) || null;
  },

  getBrouillonsForOwner(ownerId, type) {
    return this.getBrouillons().filter(b => b.ownerId === ownerId && (!type || b.type === type));
  },

  addBrouillon(data) {
    const list = this.getBrouillons();
    const now = new Date().toISOString();
    const brouillon = Object.assign({ id: generateId('draft'), dateCreation: now, dateModification: now }, data);
    list.push(brouillon);
    this.saveBrouillons(list);
    return brouillon;
  },

  deleteBrouillon(id) {
    this.saveBrouillons(this.getBrouillons().filter(b => b.id !== id));
  },

  // ---- Coffre-fort documents RH ----

  getDocuments() {
    return (this.getCurrentCompany().documents || []).slice();
  },

  saveDocuments(list) {
    const company = this.getCurrentCompany();
    company.documents = list;
    this.saveCurrentCompany(company);
    // Le contenu du fichier n'est jamais envoyé ici : seules les métadonnées + le chemin Storage
    // (une fois l'upload terminé, voir updateDocument ci-dessous) sont synchronisées.
    this._pushInBackground(window.SupabaseSync.pushDocuments(list, company.id), { kind: 'fullResync', table: 'documents', companyId: company.id });
  },

  getDocumentById(id) {
    return this.getDocuments().find(d => d.id === id) || null;
  },

  /** Accusé de lecture par le salarié concerné : écriture locale immédiate puis RPC dédiée (0066) —
   * jamais saveDocuments (resync complet de la table, refusé par RLS à un salarié, et qui effacerait
   * des lignes par omission). En cas d'échec serveur, l'état local est rétabli : une confirmation
   * jamais enregistrée ne doit pas s'afficher comme valide. */
  async accuserLectureDocument(id, employeeId) {
    const company = this.getCurrentCompany();
    const doc = (company.documents || []).find(d => d.id === id);
    if (!doc) return { success: false, error: 'Document introuvable.' };
    const avant = { at: doc.accuseLectureAt || null, par: doc.accuseLecturePar || null };
    doc.accuseLectureAt = new Date().toISOString();
    doc.accuseLecturePar = employeeId;
    this.saveCurrentCompany(company);
    try {
      await window.SupabaseSync.accuserLectureDocument(id);
      return { success: true };
    } catch (err) {
      console.error("Échec de l'accusé de lecture :", err);
      const c2 = this.getCurrentCompany();
      const d2 = (c2.documents || []).find(d => d.id === id);
      if (d2) { d2.accuseLectureAt = avant.at; d2.accuseLecturePar = avant.par; this.saveCurrentCompany(c2); }
      return { success: false, error: "La confirmation n'a pas pu être enregistrée. Réessayez." };
    }
  },

  getDocumentsForEmployee(employeeId) {
    return this.getDocuments()
      .filter(d => d.employeeId === employeeId)
      .sort((a, b) => new Date(b.dateCreation) - new Date(a.dateCreation));
  },

  addDocument(data) {
    const list = this.getDocuments();
    const now = new Date().toISOString();
    const document_ = Object.assign(makeEmptyDocument(), data, {
      id: generateId('doc'),
      dateCreation: now,
      dateModification: now
    });
    list.push(document_);
    this.saveDocuments(list);
    const employee = this.getEmployeeById(document_.employeeId);
    this.logAudit('Création', 'Document', `${employee ? employee.prenom + ' ' + employee.nom : '—'} · ${document_.categorie} · ${document_.nom}`);
    return document_;
  },

  /** §retour Betty du 23/09/2026 ("Documents, avec une diffusion") : quels salariés un périmètre de
   * diffusion désigne, au moment du dépôt (une photo, jamais recalculée après coup — un salarié qui
   * rejoint le service ensuite ne reçoit pas rétroactivement les documents déjà diffusés, exactement
   * comme une distribution papier n'atteindrait pas quelqu'un pas encore arrivé). Toujours limité aux
   * salariés actifs, jamais un salarié déjà parti. */
  resolveEmployeesForDiffusionScope(scope) {
    const employees = this.getEmployees().filter(e => !e.archive && e.statut === 'Actif');
    if (!scope || !scope.type || scope.type === 'tous') return employees;
    if (scope.type === 'etablissement') return employees.filter(e => e.etablissementId === scope.value);
    if (scope.type === 'service') return employees.filter(e => e.service === scope.value);
    if (scope.type === 'categorieSalarie') {
      const categories = this.getSettings().categoriesSalarie || [];
      return employees.filter(e => getEffectiveCategorieSalarieId(e, categories) === scope.value);
    }
    return employees;
  },

  /** Dépose UN document pour tout un périmètre plutôt qu'un salarié ressaisi/reposté autant de fois
   * qu'il y a de destinataires (retour Betty du 23/09/2026) — une ligne document PAR salarié ciblé
   * (même table, mêmes policies RLS, même mécanisme d'accusé de lecture PAR salarié qu'un document
   * individuel, voir confirmerAccuseLectureDocument, app.js — chacun confirme pour lui-même, jamais
   * un accusé global), reliées entre elles par un diffusionId commun pour le suivi ("qui a lu",
   * voir getDocumentsDiffusion). Aucun destinataire trouvé (périmètre vide) : lève une erreur plutôt
   * que de déposer un diffusionId sans aucun document, qui ne pointerait jamais vers rien. */
  diffuserDocument(data) {
    const { scope, ...champsCommuns } = data;
    const cibles = this.resolveEmployeesForDiffusionScope(scope);
    if (!cibles.length) throw new Error('Aucun salarié ne correspond à ce périmètre.');
    const diffusionId = generateId('diffusion');
    const documents = cibles.map(employee => this.addDocument({ ...champsCommuns, employeeId: employee.id, diffusionId }));
    return { diffusionId, documents };
  },

  /** Toutes les copies d'une même diffusion, pour un suivi agrégé ("qui a lu") plutôt que de devoir
   * ouvrir la fiche de chaque destinataire un par un. */
  getDocumentsDiffusion(diffusionId) {
    return this.getDocuments().filter(d => d.diffusionId === diffusionId);
  },

  /** D1 (audit fiabilité 19/08/2026) : patche `fichier` avec {nom, path} une fois l'upload Storage
   * terminé (voir uploadJustificatifBestEffort, app.js) — appelé de façon best-effort, jamais dans
   * le flux synchrone de création. */
  updateDocument(id, patch) {
    const list = this.getDocuments();
    const index = list.findIndex(d => d.id === id);
    if (index === -1) return null;
    list[index] = Object.assign({}, list[index], patch, { dateModification: new Date().toISOString() });
    this.saveDocuments(list);
    return list[index];
  },

  deleteDocument(id) {
    const doc = this.getDocumentById(id);
    this.saveDocuments(this.getDocuments().filter(d => d.id !== id));
    if (doc) {
      const employee = this.getEmployeeById(doc.employeeId);
      this.logAudit('Suppression', 'Document', `${employee ? employee.prenom + ' ' + employee.nom : '—'} · ${doc.categorie} · ${doc.nom}`);
    }
  },

  // ---- Tickets support (Phase 2 sprint amélioration RH, §16-17) ----

  getSupportTickets() {
    return (this.getCurrentCompany().supportTickets || []).slice();
  },

  getTicketById(id) {
    return this.getSupportTickets().find(t => t.id === id) || null;
  },

  getMySupportTickets(employeeId) {
    return this.getSupportTickets()
      .filter(t => t.employeeId === employeeId)
      .sort((a, b) => new Date(b.dateCreation) - new Date(a.dateCreation));
  },

  /** Visibles par un salarié donné : ses propres tickets, ou tous ceux de l'entreprise s'il a
   * gererTickets (RH/Propriétaire) — cohérent avec la policy RLS support_tickets_select. */
  getSupportTicketsVisibleTo(employee) {
    const all = this.getSupportTickets().sort((a, b) => new Date(b.dateCreation) - new Date(a.dateCreation));
    if (hasPermission(employee, PERMISSIONS.GERER_TICKETS)) return all;
    return all.filter(t => t.employeeId === employee.id);
  },

  /** L'insertion doit réussir AVANT la notification email et l'analyse IA (les deux relisent le
   * ticket depuis la base par intégrité) — mais ces deux dernières ne dépendent PAS l'une de
   * l'autre, donc lancées en parallèle plutôt qu'en chaîne pour ne pas faire attendre l'email si
   * Claude est lent/indisponible (et vice-versa). Un échec de n'importe laquelle des trois étapes
   * prévient l'utilisateur (comme _pushInBackground) mais ne perd jamais le ticket, déjà
   * enregistré localement au moment de l'appel synchrone ci-dessous. Si l'analyse IA réussit, le
   * cache local est mis à jour pour que l'écran affiche la suggestion sans recharger la page. */
  addSupportTicket(data) {
    const list = this.getSupportTickets();
    const now = new Date().toISOString();
    const ticket = Object.assign(makeEmptyTicket(), data, {
      id: generateId('tick'),
      dateCreation: now,
      dateModification: now
    });
    list.push(ticket);
    const company = this.getCurrentCompany();
    company.supportTickets = list;
    this.saveCurrentCompany(company);
    this._pushInBackground(
      window.SupabaseSync.pushSupportTickets([ticket], company.id).then(() => Promise.all([
        window.SupabaseSync.notifyNewTicket(ticket.id),
        window.SupabaseSync.analyzeTicket(ticket.id).then(result => {
          if (!result.success) return;
          const c = this.getCurrentCompany();
          const t = (c.supportTickets || []).find(x => x.id === ticket.id);
          if (t) { t.aiAnalysis = result.analysis; this.saveCurrentCompany(c); }
        })
      ])),
      // §retour QA du 26/08/2026 (point 2.6) : si SEULS notifyNewTicket/analyzeTicket échouent (le
      // ticket lui-même est bien enregistré), la nouvelle tentative retentera pushSupportTickets
      // pour rien — sans danger (23505, traité comme un succès, voir INSERT_ONLY_TABLES) mais pas
      // les effets de bord manqués (email, analyse IA), volontairement jamais rejoués ici, même
      // convention que les autres notifications "best effort" de l'app (Slack, relance...).
      { kind: 'insertOnly', table: 'support_tickets', companyId: company.id, insertIds: [ticket.id] }
    );
    const employee = this.getEmployeeById(ticket.employeeId);
    this.logAudit('Création', 'Ticket support', `${employee ? employee.prenom + ' ' + employee.nom : '—'} · ${ticket.titre}`);
    return ticket;
  },

  /** Passe par la fonction SQL atomique update_ticket_statut (0018_ticket_suivi_livraison.sql) —
   * même raison qu'addTicketComment ci-dessous : jamais de lire-modifier-réécrire de la ligne
   * complète (écraserait `data.comments`/`data.historique` avec une version locale potentiellement
   * périmée). Alimente aussi l'historique horodaté et, pour le statut "livre", la date de
   * livraison (auto, une seule fois — coalesce côté SQL). Cache local mis à jour APRÈS confirmation
   * du serveur uniquement. */
  async updateSupportTicketStatus(id, statut) {
    const employee = this.getCurrentUser();
    const auteur = employee ? `${employee.prenom} ${employee.nom}` : 'Salarié';
    const result = await window.SupabaseSync.updateTicketStatus(id, statut, auteur);
    if (!result.success) return result;
    const company = this.getCurrentCompany();
    const ticket = (company.supportTickets || []).find(t => t.id === id);
    if (ticket) {
      const now = new Date().toISOString();
      ticket.statut = statut;
      ticket.dateLivraison = statut === 'livre' ? (ticket.dateLivraison || now) : null;
      // Libellé dupliqué localement (plutôt qu'importé d'app.js, couche UI) — reste correct même si
      // TICKET_STATUT_LABELS change de forme, seul le texte de l'historique en pâtirait.
      const statutLabels = { ouvert: 'Nouvelle demande', en_cours: 'En cours', resolu: 'Terminé', livre: 'Livré', ferme: 'Fermé' };
      ticket.historique = [...(ticket.historique || []), { date: now, action: `Statut changé en « ${statutLabels[statut] || statut} »`, auteur }];
      ticket.dateModification = now;
      this.saveCurrentCompany(company);
      this.logAudit('Modification', 'Ticket support', ticket.titre, `Statut changé en « ${statut} »`);
    }
    return result;
  },

  /** Passe par la fonction SQL atomique append_ticket_comment (voir 0017_support_tickets.sql) au
   * lieu de lire-modifier-réécrire toute la ligne : un fil de support est un échange rapide à deux
   * parties (salarié ↔ BERTOLIS), le cas le plus défavorable pour perdre un message en cas
   * d'écritures presque simultanées. Le cache local n'est mis à jour qu'APRÈS confirmation du
   * serveur, et seulement en local (le commentaire est déjà écrit côté serveur par la RPC — pas de
   * second push). */
  async addTicketComment(ticketId, texte) {
    const employee = this.getCurrentUser();
    const auteur = employee ? `${employee.prenom} ${employee.nom}` : 'Salarié';
    const result = await window.SupabaseSync.appendTicketComment(ticketId, auteur, texte);
    if (!result.success) return result;
    const company = this.getCurrentCompany();
    const ticket = (company.supportTickets || []).find(t => t.id === ticketId);
    if (ticket) {
      const comment = { auteur, texte, date: new Date().toISOString() };
      ticket.comments = [...(ticket.comments || []), comment];
      ticket.dateModification = comment.date;
      this.saveCurrentCompany(company);
    }
    return result;
  },

  // ---- Entretiens annuels (§14 modules futurs, construit — voir 0020_entretiens.sql) ----
  // Workflow à 3 statuts volontairement simple (pas le moteur advanceWorkflow des congés, conçu pour
  // une chaîne de VALIDATION configurable, pas une séquence de REMPLISSAGE fixe) : 'a_planifier' →
  // 'auto_evaluation_faite' (dès que le salarié soumet) → 'cloture' (RH décide de clôturer, que le
  // manager ait rempli son retour ou non — jamais bloquant). Le remplissage du retour manager n'a pas
  // son propre statut : sa présence (retourManager non vide) suffit à le signaler dans l'UI.

  getEntretiens() {
    return (this.getCurrentCompany().entretiens || []).slice();
  },

  getEntretienById(id) {
    return this.getEntretiens().find(e => e.id === id) || null;
  },

  getEntretiensForEmployee(employeeId) {
    return this.getEntretiens()
      .filter(e => e.employeeId === employeeId)
      .sort((a, b) => new Date(b.datePrevue) - new Date(a.datePrevue));
  },

  /** Visibles par un salarié donné : les siens, ceux de son équipe s'il est manager (managerIds sur
   * le salarié CIBLE, même relation que getVisibleEmployeeIdsForCurrentUser côté app.js), ou tous
   * s'il a gererEntretiens (RH/Propriétaire) — reflète entretiens_select (0020_entretiens.sql). */
  getEntretiensVisibleTo(employee) {
    const all = this.getEntretiens().sort((a, b) => new Date(b.datePrevue) - new Date(a.datePrevue));
    if (hasPermission(employee, PERMISSIONS.GERER_ENTRETIENS)) return all;
    return all.filter(e => {
      if (e.employeeId === employee.id) return true;
      const target = this.getEmployeeById(e.employeeId);
      return Boolean(target && (target.managerIds || []).includes(employee.id));
    });
  },

  /** Planification : réservée à RH/Propriétaire (voir entretiens_insert) — le salarié ne crée jamais sa
   * propre convocation. */
  addEntretien(data) {
    const now = new Date().toISOString();
    const entretien = {
      id: generateId('entr'),
      employeeId: data.employeeId,
      type: data.type || 'professionnel', // 'professionnel' | 'bilan'
      datePrevue: data.datePrevue,
      heurePrevue: data.heurePrevue || '', // 'HH:MM', optionnel, voir openPlanEntretienModal
      dateRealisee: null,
      statut: 'a_planifier',
      objectifs: data.objectifs || '',
      autoEvaluation: '',
      retourManager: '',
      // §retour Betty du 14/09/2026 (revue concurrentielle, Entretiens) : trame paramétrable
      // (point 1), campagne (point 2), objectifs reconduits (point 4, voir openPlanEntretienModal
      // qui pré-remplit `objectifs` depuis le précédent entretien de ce salarié), validation
      // bilatérale (point 5) et besoin de formation (point 6).
      trameId: data.trameId || null,
      reponsesAutoEvaluation: {},
      reponsesRetourManager: {},
      besoinsFormation: '',
      validationEmploye: null,
      validationManager: null,
      campagneId: data.campagneId || null,
      historique: [{ date: now, action: `Entretien ${data.type === 'bilan' ? 'de bilan' : 'professionnel'} planifié pour le ${formatDate(data.datePrevue)}${data.heurePrevue ? ` à ${data.heurePrevue}` : ''}` }],
      dateCreation: now,
      dateModification: now
    };
    const company = this.getCurrentCompany();
    company.entretiens = [...(company.entretiens || []), entretien];
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushEntretiens([entretien], company.id), { kind: 'insertOnly', table: 'entretiens', companyId: company.id, insertIds: [entretien.id] });
    const employee = this.getEmployeeById(entretien.employeeId);
    this.logAudit('Création', 'Entretien', employee ? `${employee.prenom} ${employee.nom}` : '—', entretien.type);
    return entretien;
  },

  /** Rempli par le salarié concerné — fait avancer le statut une seule fois (jamais de retour en
   * arrière si le salarié modifie sa réponse après coup, tant que l'entretien n'est pas clôturé). */
  updateEntretienAutoEvaluation(id, texte) {
    const company = this.getCurrentCompany();
    const entretien = (company.entretiens || []).find(e => e.id === id);
    if (!entretien) return null;
    const now = new Date().toISOString();
    const premiereSoumission = !entretien.autoEvaluation;
    entretien.autoEvaluation = texte;
    if (entretien.statut === 'a_planifier') entretien.statut = 'auto_evaluation_faite';
    if (premiereSoumission) entretien.historique = [...(entretien.historique || []), { date: now, action: 'Auto-évaluation soumise par le salarié' }];
    entretien.dateModification = now;
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.updateEntretien(entretien, company.id), { kind: 'singleUpdate', table: 'entretiens', companyId: company.id, id: entretien.id });
    return entretien;
  },

  /** Rempli par le manager de la personne concernée — vérification d'appartenance à l'équipe déjà
   * faite côté UI (bouton visible seulement si canManageEntretienFor), ceci est la couche donnée. */
  updateEntretienRetourManager(id, texte) {
    const company = this.getCurrentCompany();
    const entretien = (company.entretiens || []).find(e => e.id === id);
    if (!entretien) return null;
    const now = new Date().toISOString();
    const premiereSoumission = !entretien.retourManager;
    entretien.retourManager = texte;
    if (premiereSoumission) entretien.historique = [...(entretien.historique || []), { date: now, action: 'Retour ajouté par le manager' }];
    entretien.dateModification = now;
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.updateEntretien(entretien, company.id), { kind: 'singleUpdate', table: 'entretiens', companyId: company.id, id: entretien.id });
    return entretien;
  },

  /** §retour Betty du 14/09/2026 (Entretiens point 6, "besoin de formation") : rempli par le
   * manager, comme retourManager — remonte ensuite dans une vue consolidée RH (voir
   * renderRestitutionFormation, app.js), plutôt que de rester enfoui dans ce seul entretien. */
  updateEntretienBesoinsFormation(id, texte) {
    const company = this.getCurrentCompany();
    const entretien = (company.entretiens || []).find(e => e.id === id);
    if (!entretien) return null;
    entretien.besoinsFormation = texte;
    entretien.dateModification = new Date().toISOString();
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.updateEntretien(entretien, company.id), { kind: 'singleUpdate', table: 'entretiens', companyId: company.id, id: entretien.id });
    return entretien;
  },

  /** §retour Betty du 14/09/2026 (Entretiens point 5, "validation bilatérale") : `role` vaut
   * 'employe' ou 'manager' — chacun valide de son côté, le salarié peut ajouter un commentaire, le
   * manager non (il a déjà retourManager pour ça). Jamais un retour en arrière une fois validé. */
  validerEntretien(id, role, commentaire) {
    const company = this.getCurrentCompany();
    const entretien = (company.entretiens || []).find(e => e.id === id);
    if (!entretien) return { success: false, error: 'Entretien introuvable.' };
    const champ = role === 'employe' ? 'validationEmploye' : 'validationManager';
    if (entretien[champ]) return { success: false, error: 'Déjà validé.' };
    entretien[champ] = role === 'employe' ? { date: new Date().toISOString(), commentaire: commentaire || '' } : { date: new Date().toISOString() };
    entretien.historique = [...(entretien.historique || []), { date: new Date().toISOString(), action: `Entretien validé par ${role === 'employe' ? 'le salarié' : 'le manager'}${commentaire ? ` (commentaire : ${commentaire})` : ''}` }];
    entretien.dateModification = new Date().toISOString();
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.updateEntretien(entretien, company.id), { kind: 'singleUpdate', table: 'entretiens', companyId: company.id, id: entretien.id });
    return { success: true, entretien };
  },

  // ---- Formation (0075) : demandes de formation, voir validerDemandeFormation ----

  getFormations() {
    return (this.getCurrentCompany().formations || []).slice();
  },

  getFormationById(id) {
    return this.getFormations().find(f => f.id === id) || null;
  },

  /** Visibles par un salarié donné : les siennes, celles de son équipe s'il est manager, toutes avec gererEntretiens — reflète formations_select (0075). */
  getFormationsVisibleTo(employee) {
    const toutes = this.getFormations().sort((a, b) => String(b.dateCreation).localeCompare(String(a.dateCreation)));
    if (hasPermission(employee, PERMISSIONS.GERER_ENTRETIENS)) return toutes;
    return toutes.filter(f => {
      if (f.employeeId === employee.id) return true;
      const cible = this.getEmployeeById(f.employeeId);
      return Boolean(cible && (cible.managerIds || []).includes(employee.id));
    });
  },

  /** `demande` : résultat de validerDemandeFormation. Statut toujours « demandée » à la création, jamais de décision. */
  addFormation(employeeId, demande, auteurId) {
    const employee = this.getEmployeeById(employeeId);
    if (!employee) return null;
    const auteur = this.getEmployeeById(auteurId || employeeId);
    const maintenant = new Date().toISOString();
    const formation = {
      id: generateId('form'), employeeId, ...demande, statut: 'demandee',
      decisionPar: null, decisionDate: null, decisionMotif: '',
      historique: [{ date: maintenant, action: 'Demande déposée' + (auteur && auteur.id !== employeeId ? ' par ' + auteur.prenom + ' ' + auteur.nom : '') }],
      dateCreation: maintenant, dateModification: maintenant
    };
    const company = this.getCurrentCompany();
    company.formations = [...(company.formations || []), formation];
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushFormations([formation], company.id), { kind: 'insertOnly', table: 'formations', companyId: company.id, insertIds: [formation.id] });
    this.logAudit('Création', 'Demande de formation', employee.prenom + ' ' + employee.nom, formation.intitule);
    return formation;
  },

  _majFormation(id, transformation) {
    const company = this.getCurrentCompany();
    const formation = (company.formations || []).find(f => f.id === id);
    if (!formation) return null;
    const maintenant = new Date().toISOString();
    transformation(formation, maintenant);
    formation.dateModification = maintenant;
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.updateFormation(formation, company.id), { kind: 'singleUpdate', table: 'formations', companyId: company.id, id: formation.id });
    return formation;
  },

  /** Correction du contenu par le demandeur, tant que la demande n'est pas traitée. */
  modifierFormation(id, demande) {
    const formation = this.getFormationById(id);
    if (!formation) return { success: false, error: 'Demande introuvable.' };
    if (formation.statut !== 'demandee') return { success: false, error: 'Cette demande a déjà été traitée : elle ne peut plus être modifiée.' };
    this._majFormation(id, (f, maintenant) => { Object.assign(f, demande); f.historique = [...(f.historique || []), { date: maintenant, action: 'Demande modifiée' }]; });
    return { success: true };
  },

  annulerFormation(id) {
    const formation = this.getFormationById(id);
    if (!formation) return { success: false, error: 'Demande introuvable.' };
    if (formation.statut !== 'demandee' && formation.statut !== 'acceptee') return { success: false, error: 'Cette demande ne peut plus être annulée.' };
    this._majFormation(id, (f, maintenant) => { f.statut = 'annulee'; f.historique = [...(f.historique || []), { date: maintenant, action: 'Demande annulée' }]; });
    this.logAudit('Annulation', 'Demande de formation', formation.intitule);
    return { success: true };
  },

  /** decision : 'acceptee' | 'refusee' (depuis « demandée ») ou 'realisee' (depuis « acceptée »). Un refus exige un motif. */
  deciderFormation(id, decision, motif, auteurId) {
    const formation = this.getFormationById(id);
    if (!formation) return { success: false, error: 'Demande introuvable.' };
    const texte = String(motif || '').trim();
    if (decision === 'realisee') {
      if (formation.statut !== 'acceptee') return { success: false, error: 'Seule une formation acceptée peut être marquée comme réalisée.' };
    } else if (decision === 'acceptee' || decision === 'refusee') {
      if (formation.statut !== 'demandee') return { success: false, error: 'Cette demande a déjà été traitée.' };
      if (decision === 'refusee' && !texte) return { success: false, error: 'Indiquez le motif du refus.' };
    } else {
      return { success: false, error: 'Décision invalide.' };
    }
    const auteur = this.getEmployeeById(auteurId);
    this._majFormation(id, (f, maintenant) => {
      f.statut = decision;
      if (decision !== 'realisee') { f.decisionPar = auteurId || null; f.decisionDate = maintenant; f.decisionMotif = texte; }
      f.historique = [...(f.historique || []), { date: maintenant, action: (decision === 'acceptee' ? 'Acceptée' : decision === 'refusee' ? 'Refusée' : 'Marquée comme réalisée') + (auteur ? ' par ' + auteur.prenom + ' ' + auteur.nom : '') + (texte ? ' : ' + texte : '') }];
    });
    this.logAudit('Validation', 'Demande de formation', formation.intitule, FORMATION_STATUT_LIBELLES[decision]);
    return { success: true };
  },

  supprimerFormation(id) {
    const company = this.getCurrentCompany();
    const formation = (company.formations || []).find(f => f.id === id);
    if (!formation) return { success: false, error: 'Demande introuvable.' };
    company.formations = company.formations.filter(f => f.id !== id);
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.deleteRow('formations', id, company.id), { kind: 'delete', table: 'formations', companyId: company.id, id });
    this.logAudit('Suppression', 'Demande de formation', formation.intitule);
    return { success: true };
  },

  // ---- Trames d'entretien (§retour Betty du 14/09/2026, point 1, "trames paramétrables") ----

  getEntretienTrames() {
    return (this.getCurrentCompany().entretienTrames || []).slice();
  },

  saveEntretienTrames(list) {
    const company = this.getCurrentCompany();
    company.entretienTrames = list;
    this.saveCurrentCompany(company);
    this._pushCompanyDataBlob(company);
  },

  creerTrameEntretien(nom, population, questions) {
    const list = this.getEntretienTrames();
    const trame = { id: generateId('trame'), nom, population: population || 'tous', questions: questions || [], dateCreation: new Date().toISOString() };
    list.push(trame);
    this.saveEntretienTrames(list);
    this.logAudit('Création', 'Trame d\'entretien', nom);
    return trame;
  },

  deleteTrameEntretien(id) {
    const trame = this.getEntretienTrames().find(t => t.id === id);
    this.saveEntretienTrames(this.getEntretienTrames().filter(t => t.id !== id));
    if (trame) this.logAudit('Suppression', 'Trame d\'entretien', trame.nom);
  },

  // ---- Campagnes d'entretiens (§retour Betty du 14/09/2026, point 2, "gestion de campagne") ----

  getEntretienCampagnes() {
    return (this.getCurrentCompany().entretienCampagnes || []).slice();
  },

  saveEntretienCampagnes(list) {
    const company = this.getCurrentCompany();
    company.entretienCampagnes = list;
    this.saveCurrentCompany(company);
    this._pushCompanyDataBlob(company);
  },

  /** Crée UNE convocation par salarié concerné, toutes tagguées `campagneId` — la population est
   * déjà résolue en liste d'employeeId par l'appelant (app.js, qui connaît le référentiel
   * catégories de salariés), cette fonction ne fait que la boucle de création + le suivi campagne. */
  lancerCampagneEntretiens(nom, type, dateLimite, employeeIds, trameId) {
    if (!employeeIds || !employeeIds.length) return { success: false, error: 'Aucun salarié concerné par cette campagne.' };
    const campagne = { id: generateId('campagne'), nom, type, dateLimite, employeeIds, statut: 'active', dateCreation: new Date().toISOString() };
    this.saveEntretienCampagnes([...this.getEntretienCampagnes(), campagne]);
    const entretiens = employeeIds.map(employeeId => this.addEntretien({ employeeId, type, datePrevue: dateLimite, trameId, campagneId: campagne.id }));
    this.logAudit('Création', 'Campagne d\'entretiens', `${nom} · ${employeeIds.length} salariés`);
    return { success: true, campagne, entretiens };
  },

  // ---- Campagne de révision salariale annuelle (§retour Betty du 14/09/2026, Rémunération point 2,
  // le plus gros chantier de ce module) : une proposition par salarié concerné, jamais appliquée au
  // salaire tant qu'elle n'est pas validée individuellement. ----

  getCampagnesRevisionSalariale() {
    return (this.getCurrentCompany().campagnesRevisionSalariale || []).slice();
  },

  saveCampagnesRevisionSalariale(list) {
    const company = this.getCurrentCompany();
    company.campagnesRevisionSalariale = list;
    this.saveCurrentCompany(company);
    this._pushCompanyDataBlob(company);
  },

  /** `salaireActuel` fige la référence au moment du lancement (même si le salaire du salarié change
   * ailleurs entre-temps, la proposition reste comparable à ce qu'elle était à l'ouverture de la
   * campagne) — jamais recalculé dynamiquement depuis la fiche salarié. */
  lancerCampagneRevisionSalariale(nom, anneeReference, dateLimite, employeeIds) {
    if (!employeeIds || !employeeIds.length) return { success: false, error: 'Aucun salarié concerné par cette campagne.' };
    const employees = this.getEmployees();
    const propositions = employeeIds.map(employeeId => {
      const employee = employees.find(e => e.id === employeeId);
      return { employeeId, salaireActuel: (employee && employee.salaireBrutMensuel) || 0, salairePropose: null, motif: '', statut: 'en_attente', dateValidation: null };
    });
    const campagne = { id: generateId('revision'), nom, anneeReference, dateLimite, propositions, statut: 'active', dateCreation: new Date().toISOString() };
    this.saveCampagnesRevisionSalariale([...this.getCampagnesRevisionSalariale(), campagne]);
    this.logAudit('Création', 'Campagne de révision salariale', `${nom} · ${employeeIds.length} salariés`);
    return { success: true, campagne };
  },

  proposerRevisionSalariale(campagneId, employeeId, salairePropose, motif) {
    const list = this.getCampagnesRevisionSalariale();
    const campagne = list.find(c => c.id === campagneId);
    if (!campagne) return { success: false, error: 'Campagne introuvable.' };
    const proposition = (campagne.propositions || []).find(p => p.employeeId === employeeId);
    if (!proposition) return { success: false, error: 'Ce salarié n\'est pas concerné par cette campagne.' };
    if (proposition.statut === 'validee') return { success: false, error: 'Cette révision a déjà été validée et appliquée : elle ne peut plus être modifiée.' };
    // Un montant négatif ou non numérique (NaN) était enregistré tel quel puis appliqué à la fiche à la validation.
    const montantPropose = typeof salairePropose === 'string' ? Number(salairePropose.replace(/\s/g, '').replace(',', '.')) : Number(salairePropose);
    if (!Number.isFinite(montantPropose) || montantPropose <= 0) return { success: false, error: "Le salaire proposé doit être un nombre positif." };
    proposition.salairePropose = montantPropose;
    proposition.motif = motif || '';
    proposition.statut = 'proposee';
    this.saveCampagnesRevisionSalariale(list);
    const salarieCible = this.getEmployeeById(employeeId);
    this.logAudit('Modification', 'Proposition de révision salariale', `${salarieCible ? salarieCible.prenom + ' ' + salarieCible.nom : employeeId} → ${proposition.salairePropose} €`);
    return { success: true, campagne };
  },

  /** Seule action qui modifie réellement le salaire du salarié — passe par updateEmployee (avec un
   * motif) pour que l'historique des salaires (employee.historiqueSalaire) trace le changement,
   * exactement comme n'importe quelle autre modification de salaireBrutMensuel. */
  validerRevisionSalariale(campagneId, employeeId) {
    const list = this.getCampagnesRevisionSalariale();
    const campagne = list.find(c => c.id === campagneId);
    if (!campagne) return { success: false, error: 'Campagne introuvable.' };
    const proposition = (campagne.propositions || []).find(p => p.employeeId === employeeId);
    if (!proposition) return { success: false, error: 'Ce salarié n\'est pas concerné par cette campagne.' };
    if (proposition.statut !== 'proposee') return { success: false, error: 'Aucune proposition en attente de validation pour ce salarié : proposez d\'abord un montant.' };
    this.updateEmployee(employeeId, { salaireBrutMensuel: proposition.salairePropose }, `Révision salariale, ${campagne.nom}${proposition.motif ? ` (${proposition.motif})` : ''}`);
    proposition.statut = 'validee';
    proposition.dateValidation = new Date().toISOString();
    this.saveCampagnesRevisionSalariale(list);
    const salarieValide = this.getEmployeeById(employeeId);
    this.logAudit('Validation', 'Révision salariale', `${salarieValide ? salarieValide.prenom + ' ' + salarieValide.nom : employeeId} → ${proposition.salairePropose} €`);
    return { success: true, campagne };
  },

  refuserRevisionSalariale(campagneId, employeeId, motifRefus) {
    const list = this.getCampagnesRevisionSalariale();
    const campagne = list.find(c => c.id === campagneId);
    if (!campagne) return { success: false, error: 'Campagne introuvable.' };
    const proposition = (campagne.propositions || []).find(p => p.employeeId === employeeId);
    if (!proposition) return { success: false, error: 'Ce salarié n\'est pas concerné par cette campagne.' };
    if (proposition.statut === 'validee') return { success: false, error: 'Cette révision a déjà été validée et appliquée.' };
    proposition.statut = 'refusee';
    if (motifRefus) proposition.motif = motifRefus;
    this.saveCampagnesRevisionSalariale(list);
    const salarieRefuse = this.getEmployeeById(employeeId);
    this.logAudit('Refus', 'Révision salariale', salarieRefuse ? `${salarieRefuse.prenom} ${salarieRefuse.nom}` : employeeId);
    return { success: true, campagne };
  },

  /** Clôture par RH/Propriétaire (gererEntretiens) — fige la date de réalisation si elle n'était pas
   * déjà renseignée (coalesce local, comme dateLivraison pour les tickets support). */
  clotureEntretien(id) {
    const company = this.getCurrentCompany();
    const entretien = (company.entretiens || []).find(e => e.id === id);
    if (!entretien) return null;
    const now = new Date().toISOString();
    entretien.statut = 'cloture';
    entretien.dateRealisee = entretien.dateRealisee || toISODate(new Date());
    entretien.historique = [...(entretien.historique || []), { date: now, action: 'Entretien clôturé' }];
    entretien.dateModification = now;
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.updateEntretien(entretien, company.id), { kind: 'singleUpdate', table: 'entretiens', companyId: company.id, id: entretien.id });
    const employee = this.getEmployeeById(entretien.employeeId);
    // Brief du 12/10/2026 (C4) : la date du dernier entretien (professionnel ou bilan) était saisie à la main —
    // clôturer l'entretien ne la mettait jamais à jour, donc le rappel restait « en retard » indéfiniment.
    // Jamais reculée : une date déjà plus récente est conservée.
    if (employee) {
      const champ = entretien.type === 'bilan' ? 'dateDernierBilanSixAns' : 'dateDernierEntretienProfessionnel';
      if (!employee[champ] || employee[champ] < entretien.dateRealisee) this.updateEmployee(employee.id, { [champ]: entretien.dateRealisee });
    }
    this.logAudit('Modification', 'Entretien', employee ? `${employee.prenom} ${employee.nom}` : '—', 'Clôturé');
    return entretien;
  },

  // ---- Boîte à idées (§14 modules futurs, construit — voir 0021_idees.sql) ----
  // Contrairement aux entretiens, visible par toute l'entreprise (tableau collectif) — pas de
  // getXxxVisibleTo ici, getIdees() suffit puisque la policy select côté serveur est déjà ouverte
  // à toute l'entreprise (voir 0021_idees.sql).

  getIdees() {
    return (this.getCurrentCompany().idees || []).slice().sort((a, b) => (b.votes || []).length - (a.votes || []).length || new Date(b.dateCreation) - new Date(a.dateCreation));
  },

  getIdeeById(id) {
    return (this.getCurrentCompany().idees || []).find(i => i.id === id) || null;
  },

  addIdee(data) {
    const now = new Date().toISOString();
    const idee = {
      id: generateId('idee'),
      employeeId: data.employeeId,
      titre: data.titre,
      description: data.description || '',
      statut: 'nouvelle',
      votes: [],
      historique: [{ date: now, action: 'Idée proposée' }],
      dateCreation: now,
      dateModification: now
    };
    const company = this.getCurrentCompany();
    company.idees = [...(company.idees || []), idee];
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushIdees([idee], company.id), { kind: 'insertOnly', table: 'idees', companyId: company.id, insertIds: [idee.id] });
    const employee = this.getEmployeeById(idee.employeeId);
    this.logAudit('Création', 'Idée', employee ? `${employee.prenom} ${employee.nom}` : '—', idee.titre);
    return idee;
  },

  /** Passe par la fonction SQL atomique toggle_idee_vote (0021_idees.sql) — jamais de lire-modifier-
   * réécrire du tableau `votes` côté client, qui écraserait le vote d'un autre salarié posé entre
   * l'hydratation locale et cet appel. Le cache local n'est mis à jour qu'APRÈS confirmation du
   * serveur (qui renvoie le tableau votes à jour), pas de mise à jour optimiste ici — contrairement
   * au reste de l'app, un double-clic sur "voter" ne doit jamais donner l'illusion d'un 2e vote. */
  async toggleIdeeVote(id) {
    const result = await window.SupabaseSync.toggleIdeeVote(id);
    if (!result.success) return result;
    const company = this.getCurrentCompany();
    const idee = (company.idees || []).find(i => i.id === id);
    if (idee) {
      idee.votes = result.votes;
      idee.dateModification = new Date().toISOString();
      this.saveCurrentCompany(company);
    }
    return result;
  },

  /** Passe par set_idee_statut (0021_idees.sql), qui vérifie lui-même gererIdees côté serveur —
   * défense en profondeur en plus du bouton masqué côté UI si l'utilisateur n'a pas la permission. */
  async setIdeeStatut(id, statut) {
    const employee = this.getCurrentUser();
    const auteur = employee ? `${employee.prenom} ${employee.nom}` : 'RH';
    const result = await window.SupabaseSync.setIdeeStatut(id, statut, auteur);
    if (!result.success) return result;
    const company = this.getCurrentCompany();
    const idee = (company.idees || []).find(i => i.id === id);
    if (idee) {
      const now = new Date().toISOString();
      idee.statut = statut;
      idee.historique = [...(idee.historique || []), { date: now, action: `Statut changé en « ${statut} »`, auteur }];
      idee.dateModification = now;
      this.saveCurrentCompany(company);
    }
    return result;
  },

  // ---- Journal d'audit ----

  getAuditLog() {
    return this.getCurrentCompany().auditLog.slice().sort((a, b) => new Date(b.date) - new Date(a.date));
  },

  /** Historique borné (2000 entrées) pour ne pas saturer le localStorage indéfiniment. */
  logAudit(action, entite, cible, details) {
    const company = this.getCurrentCompany();
    // §retour Betty du 11/09/2026 (point 1, étape 1) : DB.init() hydrate désormais _companiesCache
    // de façon asynchrone (voir idbAvailable()) — il existe donc maintenant une brève fenêtre au
    // tout premier chargement où getCompanies() peut être vide (avant que le seed de démonstration
    // n'ait eu lieu), par exemple si un rejet de promesse sans rapport (l'enregistrement du
    // ServiceWorker, non bloquant) déclenche reportClientError() pendant cette fenêtre. Rien à
    // journaliser tant qu'aucune entreprise n'existe encore : sortie silencieuse plutôt qu'un
    // TypeError qui ferait échouer reportClientError elle-même (son unique rôle est de ne jamais
    // planter, quoi qu'il arrive).
    if (!company) return;
    // Peut être absent (ex. tout premier seed, avant toute session) — jamais bloquant, l'entrée
    // reste alors sans auteur plutôt que de faire échouer l'action elle-même.
    const user = this.getCurrentUser();
    const auteur = user ? `${user.prenom} ${user.nom}` : '';
    const entry = appendAuditLogEntry(company, action, entite, cible, details, auteur);
    this.saveCurrentCompany(company);
    // §retour Betty du 22/09/2026 (revue de bugs, "tour de l'application") : le cas ci-dessus
    // (company absente) protège la fenêtre d'hydratation, mais pas le cas plus large d'un visiteur
    // JAMAIS connecté — DB.init() sème toujours une entreprise de démonstration en local, même sur
    // la page d'accueil publique, donc `company` existe déjà à ce stade même sans la moindre
    // session Supabase. Pousser vers Supabase SANS utilisateur authentifié était systématiquement
    // rejeté par la policy RLS de audit_log (code 42501) — un simple souci d'extension/bloqueur de
    // pub déclenchant reportClientError() sur la page d'accueil publique suffisait à afficher le
    // bandeau "Échec de synchronisation, ne fermez pas cette page" à un visiteur qui n'avait pourtant
    // RIEN à synchroniser, jamais connecté. L'entrée reste journalisée localement (utile si l'app est
    // consultée hors-ligne juste après une vraie connexion) ; seule la tentative réseau, qui n'a de
    // sens que pour une session authentifiée, est désormais conditionnée à sa présence.
    if (user) this._pushInBackground(window.SupabaseSync.pushAuditLogEntry(entry, company.id), { kind: 'auditLogEntry', companyId: company.id, entry });
  },

  clearAuditLog() {
    const company = this.getCurrentCompany();
    company.auditLog = [];
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushClearAuditLog(company.id), { kind: 'blob', blob: 'auditLogClear', companyId: company.id });
  },

  // ---- Favoris ----

  /** Favoris personnels à l'utilisateur connecté (pas partagés avec le reste de l'entreprise). */
  getFavoriteEmployeeIds() {
    const user = this.getCurrentUser();
    if (!user) return [];
    const company = this.getCurrentCompany();
    if (!company.favorites || Array.isArray(company.favorites)) return [];
    return company.favorites[user.id] || [];
  },

  isFavoriteEmployee(id) {
    return this.getFavoriteEmployeeIds().includes(id);
  },

  toggleFavoriteEmployee(id) {
    const user = this.getCurrentUser();
    if (!user) return false;
    const company = this.getCurrentCompany();
    if (!company.favorites || Array.isArray(company.favorites)) company.favorites = {};
    const list = company.favorites[user.id] || [];
    const index = list.indexOf(id);
    if (index === -1) list.push(id); else list.splice(index, 1);
    company.favorites[user.id] = list;
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushFavorites(company.id, company.favorites), { kind: 'blob', blob: 'favorites', companyId: company.id });
    return list.includes(id);
  },

  // ---- Notifications ----

  /** Lu/archivé sont personnels à chaque utilisateur (luPar/archivePar, par id de salarié) : une même notification peut être lue par la RH et non lue par le Propriétaire. */
  getNotifications() {
    const user = this.getCurrentUser();
    const userId = user ? user.id : null;
    return this.getCurrentCompany().notifications
      .slice()
      .sort((a, b) => new Date(b.date) - new Date(a.date))
      .map(n => Object.assign({}, n, {
        lu: Boolean(n.luPar && n.luPar[userId]),
        archive: Boolean(n.archivePar && n.archivePar[userId])
      }));
  },

  saveNotifications(list) {
    const company = this.getCurrentCompany();
    company.notifications = list;
    this.saveCurrentCompany(company);
    this._pushInBackground(window.SupabaseSync.pushNotifications(list, company.id), { kind: 'fullResync', table: 'notifications', companyId: company.id });
  },

  addNotificationsIfNew(candidates) {
    const existing = this.getCurrentCompany().notifications;
    const existingKeys = new Set(existing.map(n => n.sourceKey));
    const fresh = candidates.filter(c => !existingKeys.has(c.sourceKey));
    if (fresh.length === 0) return;
    const merged = [...fresh, ...existing].sort((a, b) => new Date(b.date) - new Date(a.date));
    this.saveNotifications(merged.length > NOTIF_STORAGE_LIMIT ? merged.slice(0, NOTIF_STORAGE_LIMIT) : merged);
  },

  markNotificationRead(id, read) {
    const user = this.getCurrentUser();
    if (!user) return;
    const list = this.getCurrentCompany().notifications;
    const index = list.findIndex(n => n.id === id);
    if (index === -1) return;
    list[index].luPar = Object.assign({}, list[index].luPar, { [user.id]: read });
    this.saveNotifications(list);
  },

  markAllNotificationsRead() {
    const user = this.getCurrentUser();
    if (!user) return;
    const list = this.getCurrentCompany().notifications.map(n =>
      Object.assign({}, n, { luPar: Object.assign({}, n.luPar, { [user.id]: true }) }));
    this.saveNotifications(list);
  },

  setNotificationArchived(id, archived) {
    const user = this.getCurrentUser();
    if (!user) return;
    const list = this.getCurrentCompany().notifications;
    const index = list.findIndex(n => n.id === id);
    if (index === -1) return;
    list[index].archivePar = Object.assign({}, list[index].archivePar, { [user.id]: archived });
    if (archived) list[index].luPar = Object.assign({}, list[index].luPar, { [user.id]: true });
    this.saveNotifications(list);
  },

  /** §correctif retour QA du 26/08/2026 : une notification "demande en attente" (ou sa relance/
   * remontée, §7.13) restait affichée indéfiniment — avec son libellé "en attente" devenu faux —
   * même une fois la demande réellement validée/refusée : addNotificationsIfNew n'est qu'additif,
   * rien ne retirait jamais une entrée devenue obsolète. Retire ici toute notification dont le
   * sourceKey est de la forme "leave-<id>"/"telework-<id>"/"expense-<id>"/"relance-<id>"/
   * "escalade-<id>" quand <id> ne correspond plus à AUCUNE demande encore "En attente" ;
   * n'importe quelle autre notification (anniversaires, tickets, entretiens...) n'est pas de ce
   * type et reste intouchée. */
  pruneResolvedRequestNotifications(pendingIds) {
    const STALE_PREFIXES = ['leave-', 'telework-', 'expense-', 'relance-', 'escalade-', 'formation-demande-'];
    const list = this.getCurrentCompany().notifications;
    const cleaned = list.filter(n => {
      const prefix = STALE_PREFIXES.find(p => n.sourceKey && n.sourceKey.startsWith(p));
      if (!prefix) return true;
      return pendingIds.has(n.sourceKey.slice(prefix.length));
    });
    if (cleaned.length !== list.length) this.saveNotifications(cleaned);
  },

  /** §correctif retour QA du 27/08/2026 (point 2) : une notification déjà enregistrée AVANT la
   * résiliation d'un module (ou créée avant le correctif de cloisonnement du 26/08/2026) restait en
   * base indéfiniment — addNotificationsIfNew est purement additif, la génération cloisonnée par
   * module (voir syncNotifications, app.js) ne protège que les notifications CRÉÉES APRÈS le
   * correctif, jamais celles déjà là. isModuleAllowed(sourceKey) est fourni par l'appelant (app.js,
   * où vivent hasModule/SOURCE_KEY_MODULE_RULES) plutôt que dupliqué ici — ce fichier ne connaît pas
   * la notion de module à la carte. */
  pruneUnsubscribedModuleNotifications(isModuleAllowed) {
    const list = this.getCurrentCompany().notifications;
    const cleaned = list.filter(n => !n.sourceKey || isModuleAllowed(n.sourceKey));
    if (cleaned.length !== list.length) this.saveNotifications(cleaned);
  },

  // ---- Authentification réelle (Supabase Auth, voir supabase-client.js — remplace la simulation
  // navigateur précédente, qui comparait un mot de passe en clair stocké dans localStorage) ----

  _currentEmployeeId: null,

  getCurrentUser() {
    if (!this._currentEmployeeId) return null;
    return this.getEmployeeById(this._currentEmployeeId);
  },

  isLoggedIn() {
    return this._currentEmployeeId !== null;
  },

  // ---- Comptes gardés en parallèle (bascule multi-entreprise, voir SAVED_ACCOUNTS_KEY) ----

  getSavedAccounts() {
    try { return JSON.parse(localStorage.getItem(SAVED_ACCOUNTS_KEY) || '[]'); }
    catch (err) { return []; }
  },

  _saveSavedAccounts(accounts) {
    localStorage.setItem(SAVED_ACCOUNTS_KEY, JSON.stringify(accounts));
  },

  /** Enregistre/actualise l'entrée de ce compte après une connexion réussie (login, restauration de
   * session, création d'entreprise) — jamais appelé directement par l'UI, uniquement par les
   * méthodes ci-dessous qui viennent de réussir une hydratation complète. */
  _upsertSavedAccount(session, employee, company) {
    if (!session || !session.user) return;
    this._currentAuthUserId = session.user.id;
    const accounts = this.getSavedAccounts();
    const idx = accounts.findIndex(a => a.id === session.user.id);
    const entry = {
      id: session.user.id,
      email: session.user.email || '',
      prenom: employee ? employee.prenom : '',
      nom: employee ? employee.nom : '',
      companyName: (company && company.raisonSociale) || '',
      // §correctif audit du 01/09/2026 : companyId (absent des comptes déjà enregistrés avant ce
      // correctif, remplacé au prochain login/bascule) permet à la Vue groupe de repérer 2 comptes
      // gardés en parallèle qui pointent en réalité vers LA MÊME entreprise (ex. 2 rôles différents
      // de Betty sur Seven Sept) et de ne jamais compter 2 fois son effectif/sa masse salariale.
      companyId: (company && company.id) || '',
      session: { access_token: session.access_token, refresh_token: session.refresh_token, expires_at: session.expires_at }
    };
    if (idx === -1) accounts.push(entry); else accounts[idx] = entry;
    this._saveSavedAccounts(accounts);
  },

  /** Le jeton d'accès est rotaté automatiquement par Supabase (TOKEN_REFRESHED) tant que l'onglet
   * reste ouvert — sans ça, le refresh_token stocké ici pour ce compte devient rapidement périmé et
   * la bascule échouerait la prochaine fois qu'on y revient, même resté connecté sans interruption.
   * Voir l'abonnement window.SupabaseSync.onSessionRefreshed dans app.js (DOMContentLoaded). */
  _touchSavedAccountToken(session) {
    if (!session || !session.user) return;
    const accounts = this.getSavedAccounts();
    const idx = accounts.findIndex(a => a.id === session.user.id);
    if (idx === -1) return;
    accounts[idx].session = { access_token: session.access_token, refresh_token: session.refresh_token, expires_at: session.expires_at };
    this._saveSavedAccounts(accounts);
  },

  removeSavedAccount(accountId) {
    this._saveSavedAccounts(this.getSavedAccounts().filter(a => a.id !== accountId));
  },

  /** Bascule vers un compte déjà enregistré (voir SAVED_ACCOUNTS_KEY) sans redemander de mot de
   * passe : réutilise son refresh_token stocké pour réactiver sa session Supabase, puis rehydrate
   * l'entreprise correspondante. Si le jeton s'avère périmé (session révoquée, mot de passe changé
   * depuis...), le compte est retiré de la liste plutôt que de rester bloqué en échec silencieux.
   *
   * LIMITE CONNUE : un seul client Supabase pour toute la page, donc UN SEUL onglet à la fois peut
   * avoir tel ou tel compte "actif" — Supabase synchronise sa session entre onglets du même
   * navigateur (stockage partagé), donc basculer ICI bascule aussi tout autre onglet déjà ouvert
   * sur ce site. Sans conséquence pour un usage à un seul onglet (le cas normal), mais un onglet
   * resté ouvert sur une autre entreprise se retrouverait basculé silencieusement en arrière-plan.
   * Isoler vraiment chaque onglet demanderait un client Supabase par onglet — hors scope ici. */
  async switchToSavedAccount(accountId) {
    const target = this.getSavedAccounts().find(a => a.id === accountId);
    if (!target) return { success: false, error: 'Compte introuvable.' };
    // §correctif retour Betty du 07/09/2026 : la session Supabase (auth.uid(), utilisée par TOUTES
    // les policies RLS) bascule DÈS la ligne suivante — this._currentEmployeeId/_companiesCache,
    // eux, ne sont mis à jour qu'à la toute fin, en cas de succès complet. Entre les deux, si
    // hydrateCurrentCompanyWithMigrations échoue (renvoie rien, OU lève une exception réseau), la
    // session réelle reste sur le NOUVEAU compte alors que l'écran continue d'afficher l'ANCIEN —
    // sans ce garde-fou, l'utilisateur restait silencieusement connecté sur le mauvais compte
    // jusqu'à ce qu'une action normale (ex. poser un congé) échoue avec une erreur RLS opaque, sans
    // lien apparent avec un changement de compte fait parfois bien plus tôt.
    const previousAccountId = this._currentAuthUserId;
    const switchResult = await window.SupabaseSync.switchToSession(target.session);
    if (!switchResult.success) {
      this.removeSavedAccount(accountId);
      return { success: false, error: 'Cette session a expiré. Reconnectez ce compte avec son mot de passe.' };
    }
    let company;
    try {
      company = await hydrateCurrentCompanyWithMigrations();
    } catch (err) {
      await this._restoreSessionAfterFailedSwitch(previousAccountId);
      return { success: false, error: `Bascule interrompue (${(err && err.message) || err}), vous restez connecté(e) sur votre compte précédent.` };
    }
    if (!company) {
      this.removeSavedAccount(accountId);
      await this._restoreSessionAfterFailedSwitch(previousAccountId);
      return { success: false, error: "Aucun salarié actif n'est associé à ce compte (compte archivé ou inexistant). Contactez votre RH." };
    }
    this._currentEmployeeId = company._currentEmployeeId;
    this._companiesCache = [company];
    this._currentAuthUserId = accountId;
    localStorage.setItem(CURRENT_COMPANY_KEY, company.id);
    const employee = this.getEmployeeById(this._currentEmployeeId);
    this.logAudit('Connexion', 'Session', `${employee.prenom} ${employee.nom} (${ROLE_LABELS[employee.role] || employee.role})`);
    return { success: true, employee };
  },

  /** Best-effort : ramène la session Supabase réelle sur le compte précédent quand une bascule a
   * échoué APRÈS que la session ait déjà changé (voir switchToSavedAccount ci-dessus). Si cette
   * restauration elle-même échoue (compte précédent introuvable, session elle aussi périmée), on ne
   * fait rien de plus — le message d'erreur déjà renvoyé à l'appelant invite de toute façon à
   * vérifier le compte actif, jamais un échec silencieux total. */
  async _restoreSessionAfterFailedSwitch(previousAccountId) {
    if (!previousAccountId) return;
    const previous = this.getSavedAccounts().find(a => a.id === previousAccountId);
    if (!previous) return;
    try { await window.SupabaseSync.switchToSession(previous.session); } catch (err) { /* best-effort */ }
  },

  /** Vide le cache de l'entreprise, en mémoire ET sur disque (correctif de la revue du 23/08/2026).
   * Sans la partie disque, tout le jeu de données (salariés, salaires, congés, journal d'audit)
   * restait lisible dans le localStorage après une déconnexion, sur un poste RH souvent partagé.
   * Rien n'est perdu : hydrateCurrentCompany() reconstruit le cache à la connexion suivante.
   *
   * À appeler sur TOUS les chemins de déconnexion, pas seulement le bouton "Se déconnecter" : une
   * connexion refusée (aucune fiche salarié, abonnement suspendu ou résilié) laissait sinon en
   * place le cache du salarié précédent sur cette machine, alors même qu'on vient de refuser
   * l'accès. */
  async _purgeLocalCompanyCache() {
    this._currentEmployeeId = null;
    this._companiesCache = null;
    this._currentAuthUserId = null;
    localStorage.removeItem(ROOT_KEY);
    localStorage.removeItem(CURRENT_COMPANY_KEY);
    // §retour Betty du 11/09/2026 (point 1, étape 1) : ROOT_KEY peut désormais vivre dans IndexedDB
    // (voir idbAvailable() plus haut) — sans cette purge, une donnée d'entreprise resterait lisible
    // sur disque après déconnexion sur un poste partagé, exactement le défaut corrigé le 23/08/2026
    // pour localStorage. Ses 4 appelants sont déjà tous dans des fonctions async ; `await` ici pour
    // garantir que la purge est bien terminée avant qu'un `switchToSavedAccount` ne reprenne la main.
    if (idbAvailable()) {
      try { await idbDelete(ROOT_KEY); } catch (err) { console.error('Purge IndexedDB incomplète.', err); }
    }
  },

  /** Déconnexion "façon Gmail" (choix explicite du 21/08/2026) : ne révoque QUE le compte actif,
   * puis bascule automatiquement sur un autre compte déjà enregistré s'il en reste un — jamais de
   * déconnexion globale surprise pour les autres comptes gardés en parallèle. */
  async logoutCurrentAccount() {
    const user = this.getCurrentUser();
    if (user) this.logAudit('Déconnexion', 'Session', `${user.prenom} ${user.nom}`);
    const leavingAccountId = this._currentAuthUserId;
    await window.SupabaseSync.signOut();
    if (leavingAccountId) this.removeSavedAccount(leavingAccountId);
    await this._purgeLocalCompanyCache();

    const remaining = this.getSavedAccounts();
    if (remaining.length > 0) {
      const switchResult = await this.switchToSavedAccount(remaining[0].id);
      if (switchResult.success) return { success: true, switchedTo: switchResult.employee };
    }
    return { success: true, switchedTo: null };
  },

  /** Point d'entrée asynchrone (le seul de toute l'authentification) : connexion Supabase Auth +
   * rapatriement complet de l'entreprise dans le cache mémoire. Une fois résolu, TOUT le reste de
   * l'app (getCurrentUser, getEmployees, etc.) reste synchrone comme avant — voir le plan de
   * migration (stratégie "cache local optimiste"). */
  async login(email, password) {
    const authResult = await window.SupabaseSync.signIn(email, password);
    if (!authResult.success) {
      return { success: false, error: 'Email ou mot de passe incorrect.' };
    }
    const company = await hydrateCurrentCompanyWithMigrations();
    if (!company) {
      await window.SupabaseSync.signOut();
      await this._purgeLocalCompanyCache();
      return { success: false, error: "Aucun salarié actif n'est associé à ce compte (compte archivé ou inexistant). Contactez votre RH." };
    }
    const statutAbonnement = company.abonnement && company.abonnement.statut;
    if (statutAbonnement === 'suspendu' || statutAbonnement === 'resilie') {
      await window.SupabaseSync.signOut();
      await this._purgeLocalCompanyCache();
      return {
        success: false,
        error: statutAbonnement === 'resilie'
          ? 'Cet abonnement a été résilié. Contactez BERTOLIS pour plus d\'informations.'
          : 'Cet abonnement est actuellement suspendu. Contactez BERTOLIS pour plus d\'informations.'
      };
    }

    this._currentEmployeeId = company._currentEmployeeId;
    this._companiesCache = [company];
    this._upsertSavedAccount(authResult.session, this.getEmployeeById(company._currentEmployeeId), company);
    localStorage.setItem(CURRENT_COMPANY_KEY, company.id);
    const employee = this.getEmployeeById(this._currentEmployeeId);
    this.logAudit('Connexion', 'Session', `${employee.prenom} ${employee.nom} (${ROLE_LABELS[employee.role] || employee.role})`);
    return { success: true, employee };
  },

  /** "Créer mon entreprise" (migration 0012) : crée un vrai compte marqué intent=creer_entreprise
   * (le trigger serveur ne tente alors aucun rattachement par domaine), puis, si une session est
   * déjà disponible (confirmation email désactivée sur ce projet), enchaîne directement sur la
   * création de l'entreprise. Sinon, la création est reportée à la prochaine restoreSession, une
   * fois l'email confirmé (voir _finalizeCompanySelfServiceCreation). */
  async signUpNewCompany(raisonSociale, email, password, nom, prenom, acceptation) {
    if (!password || password.length < 6) {
      return { success: false, error: 'Le mot de passe doit contenir au moins 6 caractères.' };
    }
    if (!raisonSociale || !nom || !prenom) {
      return { success: false, error: 'Raison sociale, nom et prénom sont obligatoires.' };
    }
    const authResult = await window.SupabaseSync.signUpNewCompany(email, password, raisonSociale, nom, prenom, acceptation);
    if (!authResult.success) {
      return { success: false, error: authResult.error };
    }
    if (authResult.emailAlreadyRegistered) {
      return { success: false, error: 'Un compte existe déjà pour cette adresse email. Connectez-vous, ou utilisez "Mot de passe oublié ?" si besoin.' };
    }
    if (authResult.needsEmailConfirmation) {
      return { success: true, needsEmailConfirmation: true };
    }
    return await this._finalizeCompanySelfServiceCreation();
  },

  /** Appelle la RPC create_company_self_service puis rapatrie l'entreprise créée. Rejouable sans
   * risque depuis restoreSession : si la fiche salarié existe déjà (création réussie lors d'un
   * appel précédent, seule l'hydratation avait échoué), la RPC renvoie une erreur "déjà associé"
   * qu'on traite ici comme un simple signal pour passer directement à l'hydratation plutôt qu'une
   * vraie erreur — dans ce cas, les données par défaut ne sont PAS re-semées (déjà faites). */
  async _finalizeCompanySelfServiceCreation() {
    const rpcResult = await window.SupabaseSync.createCompanySelfService();
    if (!rpcResult.success && !/déjà associé/i.test(rpcResult.error || '')) {
      return { success: false, error: rpcResult.error };
    }
    const company = await hydrateCurrentCompanyWithMigrations();
    if (!company) {
      return { success: false, error: 'Compte créé, mais la création de l\'entreprise a échoué. Reconnectez-vous pour réessayer.' };
    }
    this._currentEmployeeId = company._currentEmployeeId;
    this._companiesCache = [company];
    localStorage.setItem(CURRENT_COMPANY_KEY, company.id);
    const employee = this.getEmployeeById(this._currentEmployeeId);
    const session = await window.SupabaseSync.getSession();
    this._upsertSavedAccount(session, employee, company);
    if (rpcResult.success) {
      // §correctif audit du 23/08/2026 (2.2) : les 12 types par défaut doivent partir en UN SEUL
      // saveLeaveTypes(), pas 12 appels addLeaveType() séparés. addLeaveType() déclenche à chaque
      // fois un envoi en arrière-plan (_pushInBackground, jamais attendu) qui repousse TOUTE la
      // liste vers Supabase (syncTable = upsert + suppression de ce qui n'y figure pas) — 12 envois
      // partaient donc en parallèle avec des photos de longueurs différentes, et c'est la DERNIÈRE
      // suppression arrivée côté serveur qui décidait de ce qui survivait. Résultat aléatoire,
      // observé en pratique : une seule entreprise test s'est retrouvée avec "Congés payés" seul.
      const leaveTypes = seedLeaveTypes().map((lt, index) => Object.assign(makeEmptyLeaveType(), lt, { id: generateId('lt'), ordre: index }));
      this.saveLeaveTypes(leaveTypes);
      this.logAudit('Création', 'Types de congé', `${leaveTypes.length} types créés (jeu par défaut)`);
      this.saveSchoolHolidays(seedSchoolHolidays());
    }
    this.logAudit('Création', 'Entreprise', `${employee.prenom} ${employee.nom} · ${company.raisonSociale || ''}`);
    return { success: true, employee };
  },

  /** Renvoie l'email de confirmation (écran "vérifiez votre boîte mail", après signUp/signUpNewCompany)
   * — utile quand le premier email n'arrive jamais (spam, adresse mal tapée puis corrigée...), sans
   * avoir à recommencer toute l'inscription avec une autre adresse. */
  async resendSignupConfirmation(email) {
    return window.SupabaseSync.resendSignupConfirmation(email);
  },

  /** Restaure la session au chargement de la page si un jeton Supabase valide existe encore
   * (persisté par le client Supabase lui-même dans son propre coin de localStorage) — évite de
   * forcer une reconnexion à chaque rafraîchissement de page. Retourne true si une session a bien
   * été restaurée (auquel cas l'appelant peut passer directement à showApp()). */
  async restoreSession() {
    const session = await window.SupabaseSync.getSession();
    if (!session) return false;
    const company = await hydrateCurrentCompanyWithMigrations();
    if (company) {
      this._currentEmployeeId = company._currentEmployeeId;
      this._companiesCache = [company];
      this._currentAuthUserId = session.user.id;
      localStorage.setItem(CURRENT_COMPANY_KEY, company.id);
      this._upsertSavedAccount(session, this.getEmployeeById(company._currentEmployeeId), company);
      return true;
    }
    // Aucune fiche salarié trouvée : si ce compte vient d'un signUpNewCompany dont la création
    // d'entreprise avait échoué (ex. coupure réseau juste après confirmation d'email), on retente
    // ici — sans risque, voir _finalizeCompanySelfServiceCreation.
    const intent = session.user && session.user.user_metadata && session.user.user_metadata.intent;
    if (intent === 'creer_entreprise') {
      const result = await this._finalizeCompanySelfServiceCreation();
      return result.success;
    }
    // Session authentifiée sans fiche salarié correspondante — le cas le plus probable est une
    // connexion Google/Microsoft (§ intégrations SSO) avec une adresse qui ne correspond à aucun
    // salarié de l'entreprise. Jamais laisser une session à moitié valide traîner en silence
    // (l'utilisateur atterrirait muettement sur la page d'accueil publique, sans comprendre
    // pourquoi) : on déconnecte et on renseigne un message qu'app.js affichera à la place.
    await window.SupabaseSync.signOut();
    await this._purgeLocalCompanyCache();
    this._lastAuthError = 'Aucun salarié associé à ce compte. Contactez votre RH pour obtenir un accès.';
    return false;
  },

  /** Lu puis effacé une seule fois — évite qu'un message d'erreur d'authentification périmé
   * réapparaisse après un rechargement de page qui n'a plus rien à voir. */
  getLastAuthError() {
    const msg = this._lastAuthError;
    this._lastAuthError = null;
    return msg;
  },

  async loginWithOAuth(provider) {
    return window.SupabaseSync.signInWithOAuth(provider);
  },

  /** Vérifie l'ancien mot de passe en retentant une connexion (l'API Supabase Auth n'expose pas de
   * simple "vérifier le mot de passe actuel" sans redemander une authentification complète). */
  async changePassword(employeeId, currentPassword, newPassword) {
    if (!newPassword || newPassword.length < 6) {
      return { success: false, error: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' };
    }
    const employee = this.getEmployeeById(employeeId);
    const verify = await window.SupabaseSync.signIn(employee.email, currentPassword);
    if (!verify.success) return { success: false, error: 'Mot de passe actuel incorrect.' };
    const { error } = await window.SupabaseSync.updatePassword(newPassword);
    if (error) return { success: false, error: error.message };
    this.logAudit('Modification', 'Mot de passe', `${employee.prenom} ${employee.nom}`);
    return { success: true };
  },

  /** Envoie un vrai email de réinitialisation via Supabase Auth (fini le token affiché directement
   * à l'écran de la simulation précédente — l'utilisateur doit maintenant cliquer le lien reçu par
   * email, qui ramène sur cette même page en mode "récupération", voir bindGlobalEvents/app.js). */
  async requestPasswordReset(email) {
    const { error } = await window.SupabaseSync.sendPasswordResetEmail(email);
    if (error) return { success: false, error: error.message };
    return { success: true };
  },

  /** N'est valide que si l'utilisateur est arrivé via le lien de récupération envoyé par email
   * (Supabase crée alors une session temporaire "recovery" détectée par onAuthStateChange). */
  async resetPasswordWithToken(_token, newPassword) {
    if (!newPassword || newPassword.length < 6) {
      return { success: false, error: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' };
    }
    const { error } = await window.SupabaseSync.updatePassword(newPassword);
    if (error) return { success: false, error: 'Lien de réinitialisation invalide ou expiré.' };
    return { success: true };
  },

  /** Après une première connexion avec un mot de passe temporaire (créé par un Propriétaire/RH via
   * creerCompteConnexion, ou réinitialisé via forcerNouveauMotDePasse) — pas besoin de l'ancien mot
   * de passe, la session en cours suffit (même principe que resetPasswordWithToken ci-dessus). Lève
   * ensuite le drapeau data.mustChangePassword (écriture normale, autorisée sur sa propre fiche). */
  async changerMotDePassePremiereConnexion(newPassword) {
    if (!newPassword || newPassword.length < 6) {
      return { success: false, error: 'Le nouveau mot de passe doit contenir au moins 6 caractères.' };
    }
    const { error } = await window.SupabaseSync.updatePassword(newPassword);
    if (error) return { success: false, error: error.message };
    const employee = this.getCurrentUser();
    this.updateEmployee(employee.id, { mustChangePassword: false });
    this.logAudit('Modification', 'Mot de passe', `${employee.prenom} ${employee.nom} (première connexion)`);
    return { success: true };
  }
};

/**
 * Repositories (§5.3) — couche d'abstraction entre les vues et le stockage.
 * Chaque repository enveloppe les méthodes DB existantes (localStorage aujourd'hui)
 * sous un nom par entité. Le jour où le stockage devient une API REST, seul le corps
 * de ces méthodes change — aucun appelant dans app.js n'a besoin d'être modifié tant
 * qu'il passe par ces repositories plutôt que par DB.getXxx()/DB.addXxx() directement.
 * Migration progressive : le code existant continue d'appeler DB directement pour
 * l'instant (fonctionnellement identique), les nouveaux écrans doivent utiliser ces
 * repositories.
 */
const employeeRepository = {
  getAll: () => DB.getEmployees(),
  getById: (id) => DB.getEmployeeById(id),
  create: (data) => DB.addEmployee(data),
  update: (id, patch) => DB.updateEmployee(id, patch),
  ajouterContrat: (employeeId, data) => DB.addContrat(employeeId, data),
  corrigerContrat: (employeeId, contratId, data) => DB.corrigerContrat(employeeId, contratId, data),
  ajouterAvenant: (employeeId, data) => DB.addAvenant(employeeId, data),
  archive: (id, archived = true) => DB.setArchived(id, archived),
  delete: (id) => DB.deleteEmployee(id),
  ajusterCompteur: (employeeId, typeId, montant, motif) => DB.ajusterCompteurConge(employeeId, typeId, montant, motif),
  ajusterTickets: (employeeId, year, month, delta, motif) => DB.ajusterTicketsRestaurant(employeeId, year, month, delta, motif),
  traiterRegularisationTickets: (employeeId, cleSource, decision) => DB.traiterRegularisationTickets(employeeId, cleSource, decision),
  saisirCommandeTicketsMois: (employeeId, cleMois, nombre) => DB.saisirCommandeTicketsMois(employeeId, cleMois, nombre),
  ajusterVariables: (employeeId, year, month, montant, motif) => DB.ajusterVariablesPaie(employeeId, year, month, montant, motif),
  ajusterHeuresSup: (employeeId, year, month, heures, motif) => DB.ajusterHeuresSupplementaires(employeeId, year, month, heures, motif),
  ajusterReposCompensateurPris: (employeeId, year, month, heures, motif) => DB.ajusterReposCompensateurPris(employeeId, year, month, heures, motif),
  majCoordonnees: (employeeId, data) => DB.majPropresCoordonnees(employeeId, data),
  majMaCarriere: (employeeId, periodes) => DB.majMaCarriereExterne(employeeId, periodes),
  /** §retour Betty du 10/09/2026 : téléverse le fichier vers le bucket privé "employee-photos"
   * (voir 0046_employee_photos_private.sql) puis enregistre le CHEMIN obtenu sur le salarié — voir
   * DB.majMaPhoto. Plus d'URL publique permanente : renderAvatar()/hydrateAvatarImages() (app.js)
   * résolvent ce chemin en URL signée à l'affichage. */
  async uploadMyPhoto(employeeId, file) {
    const path = await window.SupabaseSync.uploadEmployeePhoto(DB.getCurrentCompanyId(), employeeId, file);
    DB.majMaPhoto(employeeId, path);
    return path;
  },
  deverrouillerCompte: (employeeId) => DB.deverrouillerCompte(employeeId),
  forcerMotDePasse: (employeeId, newPassword) => DB.forcerNouveauMotDePasse(employeeId, newPassword),
  creerCompteConnexion: (employeeId) => DB.creerCompteConnexion(employeeId),
  changerRole: (employeeId, newRole, actingUserId) => DB.changerRoleSalarie(employeeId, newRole, actingUserId),
  transferProprietaire: (newProprietaireId, nouveauRoleAncien) => DB.transferProprietaire(newProprietaireId, nouveauRoleAncien),
  getIcalToken: (scope) => DB.getIcalToken(scope),
  regenerateIcalToken: (scope) => DB.regenerateIcalToken(scope),
  renumberMatricules: () => renumberMatricules()
};

const leaveRepository = {
  getAll: () => DB.getLeaveRequests(),
  getById: (id) => DB.getLeaveRequestById(id),
  getForEmployee: (employeeId) => DB.getLeaveRequestsForEmployee(employeeId),
  create: (data) => DB.addLeaveRequest(data),
  importerHistorique: (data) => DB.importerAbsenceHistorique(data),
  importerHistoriqueLot: (lignes) => DB.importerAbsencesHistoriqueLot(lignes),
  supprimer: (id) => DB.supprimerLeaveRequest(id),
  update: (id, patch) => DB.updateLeaveRequest(id, patch),
  prolonger: (id, nouvelleDateFin, justificatif) => DB.prolongerArretMaladie(id, nouvelleDateFin, justificatif),
  regulariser: (id, patch) => DB.regulariserDemande(id, patch),
  deplacerVersType: (ids, cibleId) => DB.deplacerDemandesVersType(ids, cibleId),
  applyFermetureDecompte: (fermeture) => applyFermetureDecompte(fermeture)
};

const teleworkRepository = {
  getAll: () => DB.getTeleworkRequests(),
  getById: (id) => DB.getTeleworkRequestById(id),
  getForEmployee: (employeeId) => DB.getTeleworkRequestsForEmployee(employeeId),
  create: (data) => DB.addTeleworkRequest(data),
  update: (id, patch) => DB.updateTeleworkRequest(id, patch)
};

// Planning par postes (§10/09/2026) — voir DB.getShifts.
const shiftRepository = {
  getAll: () => DB.getShifts(),
  getById: (id) => DB.getShiftById(id),
  create: (data) => DB.addShift(data),
  update: (id, patch) => DB.updateShift(id, patch),
  delete: (id) => DB.deleteShift(id)
};

const shiftSwapRepository = {
  getAll: () => DB.getShiftSwapRequests(),
  getById: (id) => DB.getShiftSwapRequestById(id),
  proposer: (shiftId, employeeId) => DB.proposerEchangeShift(shiftId, employeeId),
  accepter: (requestId, destinataireId) => DB.accepterEchangeShift(requestId, destinataireId),
  traiter: (requestId, accepter) => DB.traiterEchangeShift(requestId, accepter)
};

const weekTemplateRepository = {
  getAll: () => DB.getWeekTemplates(),
  getById: (id) => DB.getWeekTemplateById(id),
  enregistrer: (nom, shifts) => DB.enregistrerModeleSemaine(nom, shifts),
  appliquer: (id) => DB.appliquerModeleSemaine(id),
  delete: (id) => DB.deleteWeekTemplate(id)
};

const documentTemplateRepository = {
  getAll: () => DB.getDocumentTemplates(),
  getById: (id) => DB.getDocumentTemplateById(id),
  create: (data) => DB.addDocumentTemplate(data),
  update: (id, patch) => DB.updateDocumentTemplate(id, patch),
  delete: (id) => DB.deleteDocumentTemplate(id)
};

const clauseContratRepository = {
  getAll: () => DB.getClausesContrat(),
  getById: (id) => DB.getClauseContratById(id),
  create: (data) => DB.addClauseContrat(data),
  update: (id, patch) => DB.updateClauseContrat(id, patch),
  delete: (id) => DB.deleteClauseContrat(id)
};

const expenseRepository = {
  getAll: () => DB.getExpenses(),
  getById: (id) => DB.getExpenseById(id),
  getForEmployee: (employeeId) => DB.getExpensesForEmployee(employeeId),
  create: (data) => DB.addExpense(data),
  update: (id, patch) => DB.updateExpense(id, patch),
  recalculerIndemnitesKilometriques: (employeeId, annee) => DB.recalculerIndemnitesKilometriques(employeeId, annee)
};

const expenseDossierRepository = {
  getAll: () => DB.getExpenseDossiers(),
  getById: (id) => DB.getExpenseDossierById(id),
  creer: (employeeId, motif, expenseIds) => DB.creerDossierFrais(employeeId, motif, expenseIds)
};

const releveBancaireRepository = {
  getAll: () => DB.getRelevesBancaires(),
  importer: (csvText) => DB.importerReleveBancaire(csvText),
  rapprocherAuto: () => DB.rapprocherAutomatiquement(),
  rapprocherManuel: (ligneId, expenseId) => DB.rapprocherManuellement(ligneId, expenseId),
  annuler: (ligneId) => DB.annulerRapprochement(ligneId),
  supprimer: (ligneId) => DB.supprimerLigneReleve(ligneId)
};

const draftRepository = {
  getById: (id) => DB.getBrouillonById(id),
  getForOwner: (ownerId, type) => DB.getBrouillonsForOwner(ownerId, type),
  create: (data) => DB.addBrouillon(data),
  delete: (id) => DB.deleteBrouillon(id)
};

const documentRepository = {
  getAll: () => DB.getDocuments(),
  getById: (id) => DB.getDocumentById(id),
  getForEmployee: (employeeId) => DB.getDocumentsForEmployee(employeeId),
  create: (data) => DB.addDocument(data),
  update: (id, patch) => DB.updateDocument(id, patch),
  accuserLecture: (id, employeeId) => DB.accuserLectureDocument(id, employeeId),
  delete: (id) => DB.deleteDocument(id),
  diffuser: (data) => DB.diffuserDocument(data),
  resolveEmployeesForScope: (scope) => DB.resolveEmployeesForDiffusionScope(scope),
  getDiffusion: (diffusionId) => DB.getDocumentsDiffusion(diffusionId)
};

const supportTicketRepository = {
  getAll: () => DB.getSupportTickets(),
  getById: (id) => DB.getTicketById(id),
  getMine: (employeeId) => DB.getMySupportTickets(employeeId),
  getVisibleTo: (employee) => DB.getSupportTicketsVisibleTo(employee),
  create: (data) => DB.addSupportTicket(data),
  updateStatus: (id, statut) => DB.updateSupportTicketStatus(id, statut),
  addComment: (id, texte) => DB.addTicketComment(id, texte)
};

const entretienRepository = {
  getAll: () => DB.getEntretiens(),
  getById: (id) => DB.getEntretienById(id),
  getForEmployee: (employeeId) => DB.getEntretiensForEmployee(employeeId),
  getVisibleTo: (employee) => DB.getEntretiensVisibleTo(employee),
  create: (data) => DB.addEntretien(data),
  submitAutoEvaluation: (id, texte) => DB.updateEntretienAutoEvaluation(id, texte),
  submitRetourManager: (id, texte) => DB.updateEntretienRetourManager(id, texte),
  cloturer: (id) => DB.clotureEntretien(id),
  submitBesoinsFormation: (id, texte) => DB.updateEntretienBesoinsFormation(id, texte),
  valider: (id, role, commentaire) => DB.validerEntretien(id, role, commentaire)
};

const entretienTrameRepository = {
  getAll: () => DB.getEntretienTrames(),
  creer: (nom, population, questions) => DB.creerTrameEntretien(nom, population, questions),
  delete: (id) => DB.deleteTrameEntretien(id)
};

const formationRepository = {
  getAll: () => DB.getFormations(),
  getById: (id) => DB.getFormationById(id),
  getVisibleTo: (employee) => DB.getFormationsVisibleTo(employee),
  creer: (employeeId, demande, auteurId) => DB.addFormation(employeeId, demande, auteurId),
  modifier: (id, demande) => DB.modifierFormation(id, demande),
  annuler: (id) => DB.annulerFormation(id),
  decider: (id, decision, motif, auteurId) => DB.deciderFormation(id, decision, motif, auteurId),
  supprimer: (id) => DB.supprimerFormation(id)
};

const entretienCampagneRepository = {
  getAll: () => DB.getEntretienCampagnes(),
  lancer: (nom, type, dateLimite, employeeIds, trameId) => DB.lancerCampagneEntretiens(nom, type, dateLimite, employeeIds, trameId)
};

const revisionSalarialeRepository = {
  getAll: () => DB.getCampagnesRevisionSalariale(),
  lancer: (nom, anneeReference, dateLimite, employeeIds) => DB.lancerCampagneRevisionSalariale(nom, anneeReference, dateLimite, employeeIds),
  proposer: (campagneId, employeeId, salairePropose, motif) => DB.proposerRevisionSalariale(campagneId, employeeId, salairePropose, motif),
  valider: (campagneId, employeeId) => DB.validerRevisionSalariale(campagneId, employeeId),
  refuser: (campagneId, employeeId, motifRefus) => DB.refuserRevisionSalariale(campagneId, employeeId, motifRefus)
};

const ideeRepository = {
  getAll: () => DB.getIdees(),
  getById: (id) => DB.getIdeeById(id),
  create: (data) => DB.addIdee(data),
  toggleVote: (id) => DB.toggleIdeeVote(id),
  setStatut: (id, statut) => DB.setIdeeStatut(id, statut)
};

const serviceRepository = {
  getAll: () => DB.getServices(),
  getById: (id) => DB.getServiceById(id),
  create: (nom) => DB.addService(nom),
  rename: (id, nom) => DB.renameService(id, nom),
  delete: (id) => DB.deleteService(id)
};

const etablissementRepository = {
  getAll: () => DB.getEtablissements(),
  getById: (id) => DB.getEtablissementById(id),
  create: (data) => DB.addEtablissement(data),
  update: (id, patch) => DB.updateEtablissement(id, patch),
  delete: (id) => DB.deleteEtablissement(id),
  regenererPointageToken: (id) => DB.regenererPointageToken(id)
};

// Pointeuse QR (§11/09/2026) — voir DB.getPointages/enregistrerPointage.
const pointageRepository = {
  getAll: () => DB.getPointages(),
  getForEmployeeOnDate: (employeeId, date) => DB.getPointagesForEmployeeOnDate(employeeId, date),
  enregistrer: (employeeId, etablissementId, token) => DB.enregistrerPointage(employeeId, etablissementId, token),
  regulariser: (pointageId, patch, motif, auteurId) => DB.regulariserPointage(pointageId, patch, motif, auteurId),
  ajouterOublie: (employeeId, etablissementId, date, heureArrivee, heureDepart, motif, auteurId) => DB.ajouterPointageOublie(employeeId, etablissementId, date, heureArrivee, heureDepart, motif, auteurId)
};

const companyRepository = {
  getCurrent: () => DB.getCurrentCompany(),
  getProfile: () => DB.getCompanyProfile(),
  saveProfile: (profile) => DB.saveCompanyProfile(profile),
  /** Affiché en haut de la page publique de candidature (Embauche) en plus du nom — voir
   * get_company_public_info. Upload direct (pas de cache local optimiste, comme les autres
   * uploads de fichiers de l'app) : la vraie URL publique ne peut venir que du serveur. */
  async uploadLogo(file) {
    const url = await window.SupabaseSync.uploadCompanyLogo(DB.getCurrentCompanyId(), file);
    DB.saveCompanyProfile({ logo: url });
    return url;
  }
};

const authRepository = {
  getCurrentUser: () => DB.getCurrentUser(),
  isLoggedIn: () => DB.isLoggedIn(),
  login: (email, password) => DB.login(email, password),
  loginWithOAuth: (provider) => DB.loginWithOAuth(provider),
  signUpNewCompany: (raisonSociale, email, password, nom, prenom, acceptation) => DB.signUpNewCompany(raisonSociale, email, password, nom, prenom, acceptation),
  resendSignupConfirmation: (email) => DB.resendSignupConfirmation(email),
  logout: () => DB.logoutCurrentAccount(),
  changePassword: (employeeId, currentPassword, newPassword) => DB.changePassword(employeeId, currentPassword, newPassword),
  requestPasswordReset: (email) => DB.requestPasswordReset(email),
  resetPasswordWithToken: (token, newPassword) => DB.resetPasswordWithToken(token, newPassword),
  changerMotDePassePremiereConnexion: (newPassword) => DB.changerMotDePassePremiereConnexion(newPassword),
  getSavedAccounts: () => DB.getSavedAccounts(),
  getCurrentAccountId: () => DB._currentAuthUserId,
  switchAccount: (accountId) => DB.switchToSavedAccount(accountId),
  removeSavedAccount: (accountId) => DB.removeSavedAccount(accountId)
};

const settingsRepository = {
  getSettings: () => DB.getSettings(),
  saveSettings: (settings) => DB.saveSettings(settings),
  enregistrerIndexEgalite: (year, note, datePublication, mesuresCorrectives) => DB.enregistrerIndexEgalite(year, note, datePublication, mesuresCorrectives)
};

/** Contrairement à settingsRepository, ne vit pas dans le cache local optimiste (company.settings) :
 * le webhook Slack est un secret protégé par RLS (0022_integrations.sql), jamais rapatrié à
 * l'hydratation pour un salarié sans gererParametres — ces deux appels vont donc lire/écrire
 * directement Supabase, pas de lecture locale "instantanée" possible ici (léger flash de chargement
 * assumé sur l'onglet Paramètres → Intégrations, seul endroit qui les appelle). */
const integrationsRepository = {
  get: () => window.SupabaseSync.getCompanyIntegrations(DB.getCurrentCompany().id),
  save: (patch) => window.SupabaseSync.saveCompanyIntegrations(DB.getCurrentCompany().id, patch)
};

/** Journal de paie mensuel (0071) : comme integrationsRepository, jamais dans le cache local optimiste — données
 * financières réservées à voirInfosFinancieres par RLS, lues et écrites directement sur Supabase. */
const journalPaieRepository = {
  get: (periode) => window.SupabaseSync.getJournalPaie(DB.getCurrentCompany().id, periode),
  save: (periode, journal) => window.SupabaseSync.saveJournalPaie(DB.getCurrentCompany().id, periode, journal),
  remove: (periode) => window.SupabaseSync.deleteJournalPaie(DB.getCurrentCompany().id, periode)
};

/** Candidatures reçues via le QR code "Embauche" (voir renderEmbauche, app.js). Comme
 * integrationsRepository : jamais dans le cache local optimiste (company.*) — de nouvelles
 * candidatures peuvent arriver n'importe quand depuis le formulaire public, sans qu'aucun signal
 * temps réel ne prévienne l'onglet ouvert ; toujours une lecture fraîche à l'ouverture de l'écran. */
const candidatureRepository = {
  getAll: () => window.SupabaseSync.getCandidatures(DB.getCurrentCompany().id),
  marquerEmbauchee: (id, employeeId) => window.SupabaseSync.setCandidatureStatut(id, 'embauchee', employeeId),
  archiver: (id) => window.SupabaseSync.setCandidatureStatut(id, 'archivee', null),
  // §retour Betty du 14/09/2026 (Embauche point 1, "suivi par étapes réel") : fait avancer une
  // candidature d'une étape intermédiaire à l'autre (nouvelle → entretien → offre) — jamais vers
  // embauchee/archivee, qui restent réservées à marquerEmbauchee/reject (chacune a sa propre
  // conséquence : création de la fiche salarié, ou email au candidat) plutôt qu'un simple changement
  // de statut silencieux.
  avancerStatut: (id, statut) => window.SupabaseSync.setCandidatureStatut(id, statut, null),
  getFileUrl: (path) => window.SupabaseSync.getCandidatureFileUrl(path),
  /** "Pas intéressé" (demande du 17/08/2026) : envoie le message par email au candidat PUIS
   * archive — jamais un archivage silencieux (voir candidature-reject, Edge Function/Resend). */
  reject: (id, message) => window.SupabaseSync.rejectCandidature(id, message),
  /** §retour Betty du 22/09/2026 ("on a fait des tests... je ne peux pas les supprimer") : retire
   * définitivement la candidature ET les fichiers déposés. Distinct d'archiver, qui ne fait que
   * déplacer la carte dans une autre colonne. Voir 0063_supprimer_candidature.sql. */
  supprimer: (id) => window.SupabaseSync.supprimerCandidature(id),
  // §retour Betty du 14/09/2026 ("embauche tu peux augmenté") : voir 0056_candidature_creneaux_evaluations.sql.
  // Remplace toujours la liste ENTIÈRE des créneaux proposés (jamais un simple ajout) — proposer de
  // nouveaux créneaux annule forcément la confirmation précédente, donc creneauChoisiId repart à null.
  proposerCreneaux: (id, creneaux) => window.SupabaseSync.setCandidatureData(id, { creneauxProposes: creneaux, creneauChoisiId: null }),
  choisirCreneau: (id, creneauId) => window.SupabaseSync.setCandidatureData(id, { creneauChoisiId: creneauId }),
  ajouterEvaluation: (id, evaluations) => window.SupabaseSync.setCandidatureData(id, { evaluations })
};

const categorieSalarieRepository = {
  getAll: () => DB.getCategoriesSalarie(),
  getById: (id) => DB.getCategoriesSalarie().find(c => c.id === id) || null,
  create: (data) => DB.addCategorieSalarie(data),
  update: (id, patch) => DB.updateCategorieSalarie(id, patch),
  delete: (id) => DB.deleteCategorieSalarie(id)
};

const leaveTypeRepository = {
  getLeaveTypes: () => DB.getLeaveTypes(),
  getLeaveTypeById: (id) => DB.getLeaveTypeById(id),
  addLeaveType: (data) => DB.addLeaveType(data),
  updateLeaveType: (id, patch) => DB.updateLeaveType(id, patch),
  duplicateLeaveType: (id) => DB.duplicateLeaveType(id),
  deleteLeaveType: (id) => DB.deleteLeaveType(id),
  reorderLeaveType: (id, direction) => DB.reorderLeaveType(id, direction)
};

/** Paiement Stripe réel (voir supabase/functions/billing) — chaque appel passe par le jeton de
 * connexion en cours, vérifié côté serveur (permission gererAbonnements) avant toute action.
 * returnBase (origin + chemin du dossier courant) permet à la fonction serveur de renvoyer vers
 * la bonne page même quand le site est servi depuis un sous-dossier (ex. GitHub Pages :
 * https://<compte>.github.io/SevenRH/), où se fier au seul en-tête "origin" échouerait. */
function currentReturnBase() {
  return window.location.origin + window.location.pathname.replace(/[^/]*$/, '');
}

const billingRepository = {
  // modules : [{ key, quantite }] — voir LANDING_ALACARTE_MODULES/renderParametresAbonnement
  // (app.js). quantite = nombre de salariés facturés pour CE module, choisi librement par le
  // client pour chaque module (généralisé le 16/09/2026, plafonné à l'effectif réel côté serveur).
  checkout: (modules, periodicite) => window.SupabaseSync.invokeBilling('checkout', { modules, periodicite, returnBase: currentReturnBase() }),
  // Ajoute/retire des modules ou change leur quantité sur un abonnement à la carte déjà actif —
  // même forme de payload que checkout, mais modifie l'abonnement Stripe existant (proration) au
  // lieu d'en créer un nouveau. Jamais utilisé pour tout annuler (garder au moins un module reste
  // obligatoire côté serveur) — l'annulation complète reste réservée au portail Stripe.
  updateModules: (modules, periodicite) => window.SupabaseSync.invokeBilling('update-modules', { modules, periodicite }),
  // quantiteOverrides : { [moduleKey]: nombre } — module absent de l'objet : sa quantité facturée
  // est simplement plafonnée à l'effectif actuel si besoin, jamais augmentée automatiquement (un
  // choix de quantité réduite pour un module reste toujours volontaire, jamais écrasé).
  resync: (quantiteOverrides) => window.SupabaseSync.invokeBilling('resync', { quantites: quantiteOverrides || {} }),
  portal: () => window.SupabaseSync.invokeBilling('portal', { returnBase: currentReturnBase() }),
  confirm: (sessionId) => window.SupabaseSync.invokeBilling('confirm', { sessionId })
};

const notificationRepository = {
  getNotifications: () => DB.getNotifications(),
  saveNotifications: (list) => DB.saveNotifications(list),
  addNotificationsIfNew: (candidates) => DB.addNotificationsIfNew(candidates),
  markNotificationRead: (id, read) => DB.markNotificationRead(id, read),
  markAllNotificationsRead: () => DB.markAllNotificationsRead(),
  setNotificationArchived: (id, archived) => DB.setNotificationArchived(id, archived),
  pruneResolvedRequestNotifications: (pendingIds) => DB.pruneResolvedRequestNotifications(pendingIds),
  pruneUnsubscribedModuleNotifications: (isModuleAllowed) => DB.pruneUnsubscribedModuleNotifications(isModuleAllowed)
};

const favoriteRepository = {
  getFavoriteEmployeeIds: () => DB.getFavoriteEmployeeIds(),
  isFavoriteEmployee: (id) => DB.isFavoriteEmployee(id),
  toggleFavoriteEmployee: (id) => DB.toggleFavoriteEmployee(id)
};

const schoolHolidayRepository = {
  getSchoolHolidays: () => DB.getSchoolHolidays(),
  saveSchoolHolidays: (data) => DB.saveSchoolHolidays(data)
};

const auditLogRepository = {
  getAuditLog: () => DB.getAuditLog(),
  logAudit: (action, entite, cible, details) => DB.logAudit(action, entite, cible, details),
  clearAuditLog: () => DB.clearAuditLog()
};

/** §retour Betty du 18/09/2026 (point 5) : sexe (état civil, binaire, obligatoire : alimente
 * registre/DSN/index égalité) reste lisible même sur une fiche créée avant l'existence de ce champ,
 * qui n'avait alors que l'ancien "genre" (optionnel, cf. suiviGenreActive) — jamais une migration
 * d'écriture, juste un repli de lecture qui ne s'éteint jamais. Voir getCiviliteAffichee ci-dessous
 * pour la civilité d'usage (distincte, optionnelle, celle qui accorde réellement les documents). */
function getSexe(employee) {
  if (employee.sexe === 'Homme' || employee.sexe === 'Femme') return employee.sexe;
  if (employee.genre === 'Homme' || employee.genre === 'Femme') return employee.genre;
  return '';
}

/** Civilité D'USAGE (Madame/Monsieur/ne pas accorder), distincte du sexe à l'état civil ci-dessus :
 * optionnelle, sert uniquement à accorder l'affichage/les documents. "ne_pas_accorder" (choix
 * explicite) et une fiche non renseignée donnent tous les deux '' ici (aucune civilité affichée,
 * jamais une civilité inventée) ; SEULE une fiche jamais renseignée retombe sur le sexe à l'état
 * civil pour proposer une civilité par défaut RAISONNABLE, jamais sur une valeur figée ("M." par
 * défaut, l'ancien comportement que Betty a explicitement demandé d'arrêter). */
function getCiviliteAffichee(employee) {
  if (employee.civilite === 'Madame' || employee.civilite === 'Monsieur') return employee.civilite;
  if (employee.civilite === 'ne_pas_accorder') return '';
  const sexe = getSexe(employee);
  return sexe === 'Homme' ? 'Monsieur' : sexe === 'Femme' ? 'Madame' : '';
}

/** §retour Betty du 19/09/2026 (point 1.3, "intercalaire Contrat") : un contrat de la suite
 * employee.contrats (voir makeEmptyEmployee ci-dessous). Champs volontairement identiques à ceux
 * jusqu'ici à plat sur l'employé (typeContrat/tempsTravail/pourcentageActivite/horairesHebdo/
 * forfait/salaireBrutMensuel) : DB.addContrat les reporte sur l'employé à chaque nouveau contrat,
 * pour que le reste de l'application (paie estimée, effectifs, exports...) continue de les lire
 * sans être réécrit. dateFin reste vide tant que le contrat est "courant" — DB.addContrat la remplit
 * automatiquement (veille de la dateDebut du contrat suivant) au moment où un nouveau contrat
 * commence, sauf si elle a déjà été fixée à l'avance (ex. un CDD à terme connu). */
/** §retour Betty du 22/09/2026 (point 3.1, "le modèle de contrat est trop pauvre") : jusqu'ici
 * seuls dateDebut/dateFin/typeContrat/tempsTravail/pourcentageActivite/horairesHebdo/forfait/
 * salaireBrutMensuel existaient, et "Nouveau contrat" n'en exposait que 5 des 8 (pourcentageActivite/
 * horairesHebdo recopiés silencieusement depuis la fiche, jamais réellement saisis à la création).
 * Complété avec le "socle indispensable" cité par Betty (motif de recours, poste, classification,
 * statut cadre, établissement, période d'essai) + la rémunération (primes récurrentes, part
 * variable, avantages en nature) + un commentaire libre et des clauses piochées dans la bibliothèque
 * (clauseContratRepository, voir openGenererProjetContratModal, app.js).
 * §clarifications actées avec Betty avant de commencer :
 *   - le POSTE appartient désormais au contrat (comme typeContrat) : un changement de poste passe
 *     par un nouveau contrat ou un avenant, jamais une simple modification de la fiche (voir
 *     openEmployeeModal, renderConfidentialEmployeeFieldset — même traitement que typeContrat) ; la
 *     fiche continue de n'afficher QUE la valeur du contrat en cours (employee.poste, mirroré comme
 *     les autres champs contractuels, voir DB.addContrat/corrigerContrat).
 *   - les congés/RTT ne sont JAMAIS dupliqués ici : ce sont des compteurs vivants gérés ailleurs
 *     (Types de congés), pas des valeurs figées sur un contrat. Seule une VRAIE dérogation plus
 *     favorable qu'un accord/la loi aurait un sens sur un contrat — hors périmètre pour l'instant,
 *     à documenter au cas par cas dans le commentaire libre plutôt que d'ajouter un champ dédié
 *     qui inviterait à ressaisir (et donc désynchroniser) un compteur qui vit déjà ailleurs. */
function makeEmptyContrat() {
  return {
    id: null, dateDebut: '', dateFin: '', typeContrat: '',
    // Obligatoire pour un CDD/intérim (Art. L1242-12) : la raison légale du recours à un contrat à
    // terme plutôt qu'un CDI (remplacement, accroissement d'activité, emploi saisonnier...). Jamais
    // un champ libre sans guide : voir MOTIFS_RECOURS_CDD (app.js) pour les intitulés proposés.
    motifRecours: '',
    poste: '', classification: '', statutCadre: false, etablissementId: '',
    dateFinPeriodeEssai: '', periodeEssaiRenouvelee: false,
    tempsTravail: 'Temps plein', pourcentageActivite: 100, horairesHebdo: 35, forfait: 'Aucun',
    salaireBrutMensuel: 0,
    // §retour Betty du 23/09/2026 ("les éléments de rémunération manquent sur la fiche") : nombre de
    // mois sur lesquels le salaire annuel est réparti — 12 par défaut, 13/14 pour un 13ᵉ/14ᵉ mois.
    // Un scalaire volontairement simple (jamais une "prime de 13ᵉ mois" distincte dans
    // primesRecurrentes ci-dessous) : c'est une façon de RÉPARTIR le même salaire annuel, pas un
    // élément de rémunération supplémentaire qui s'ajouterait au total.
    nombreMoisSalaire: 12,
    // [{ id, libelle, montant, periodicite }] — primes récurrentes distinctes d'une prime
    // exceptionnelle (qui resterait un simple avenant ponctuel, pas une clause du contrat).
    primesRecurrentes: [],
    partVariable: '',
    // §retour Betty du 23/09/2026 : restructuré en liste [{ id, nature, valeur }] (comme
    // primesRecurrentes ci-dessus) — un texte libre unique ne permettait ni de totaliser, ni
    // d'exporter la valeur des avantages, seulement de la décrire en prose.
    avantagesNature: [],
    commentaire: '',
    // Ids piochés dans clauseContratRepository au moment de la génération du projet — une COPIE du
    // choix, jamais une référence vivante : supprimer/modifier une clause plus tard ne doit jamais
    // changer silencieusement ce qu'un contrat déjà généré est censé avoir contenu.
    clauseIds: [],
    dateCreation: null
  };
}

/** Intitulés usuels (Art. L1242-2/L1251-6) — point de départ, jamais exhaustif : la qualification
 * juridique exacte d'un motif de recours reste la responsabilité de l'entreprise/son conseil. */
const MOTIFS_RECOURS_CDD = [
  'Remplacement d\'un salarié absent', 'Accroissement temporaire d\'activité', 'Emploi à caractère saisonnier',
  'Contrat d\'usage (secteur défini par décret ou accord)', 'Remplacement d\'un chef d\'entreprise/exploitant', 'Autre motif légal'
];

/** §retour Betty du 22/09/2026 (point 3.1) : un seul endroit pour la liste des champs contractuels
 * mirorés sur l'employé quand le contrat concerné est bien le plus récent (voir DB.addContrat/
 * corrigerContrat) — évite qu'ajouter un champ au socle du contrat oublie l'un des deux appelants.
 * poste rejoint ici la liste historique (typeContrat, tempsTravail...) : le poste appartient
 * désormais au contrat (défaut 3.1), un changement de poste passe par un nouveau contrat/avenant,
 * jamais une simple modification de la fiche — voir renderEmployeeFicheTab/openEmployeeModal. */
function champsContratAMirorerSurEmploye(contrat) {
  return {
    typeContrat: contrat.typeContrat, dateFinContrat: contrat.dateFin,
    tempsTravail: contrat.tempsTravail, pourcentageActivite: contrat.pourcentageActivite,
    horairesHebdo: contrat.horairesHebdo, forfait: contrat.forfait, salaireBrutMensuel: contrat.salaireBrutMensuel,
    nombreMoisSalaire: contrat.nombreMoisSalaire,
    poste: contrat.poste, classification: contrat.classification, statutCadre: contrat.statutCadre,
    etablissementId: contrat.etablissementId, dateFinPeriodeEssai: contrat.dateFinPeriodeEssai,
    motifRecours: contrat.motifRecours
  };
}

/** Structure complète d'une fiche salarié (valeurs par défaut). */
function makeEmptyEmployee() {
  return {
    id: null,
    matricule: '',
    photo: null,
    // §retour Betty du 18/09/2026 (point 5) : plus de valeur forcée à la création ("M." par défaut
    // jusqu'ici) — un choix explicite (ou implicite via le sexe à l'état civil, voir
    // getCiviliteAffichee) est désormais attendu, jamais présumé.
    civilite: '',
    nom: '',
    // §retour Betty du 18/09/2026 (point 5) : nom sous lequel le salarié souhaite être identifié au
    // quotidien (mariage, usage personnel...), distinct du nom légal ci-dessus — jamais utilisé pour
    // un document officiel (registre, paie, DSN), qui reste sur le nom légal.
    nomUsage: '',
    prenom: '',
    email: '',
    telephone: '',
    adresse: { rue: '', codePostal: '', ville: '' },
    dateNaissance: '',
    lieuNaissance: '',
    nationalite: 'Française',
    numeroSecu: '',
    // §retour Betty du 18/09/2026 (point 5) : "Sexe (état civil)" — binaire, obligatoire, alimente
    // registre/DSN/index égalité (voir getSexe ci-dessus). Distinct de civilite (civilité D'USAGE,
    // optionnelle, purement d'affichage). Remplace l'ancien champ "genre" pour cet usage légal :
    // "genre" reste lu en repli sur une fiche déjà existante (voir getSexe), jamais réutilisé pour
    // une saisie nouvelle.
    sexe: '',

    dateEmbauche: '',
    etablissementId: '', // §12 : chaque salarié doit être rattaché à un établissement
    service: '',
    equipe: '',
    poste: '',
    // §retour Betty du 22/09/2026 (point 3.1) : poste appartient désormais au contrat (comme
    // typeContrat) — ces 2 champs à plat, ainsi que motifRecours, suivent le même traitement
    // (mirorés depuis le contrat courant, voir champsContratAMirorerSurEmploye, jamais modifiables
    // directement depuis "Modifier le salarié" en édition).
    classification: '', statutCadre: false, motifRecours: '',
    managerIds: [], // un salarié peut avoir zéro, un ou plusieurs managers
    conventionCollective: '',
    statutPro: 'Non cadre', // conservé pour compatibilité (affichage/exports existants), voir categorieSalarieId
    categorieSalarieId: null, // §10 sprint amélioration, voir getEffectiveCategorieSalarieId()

    typeContrat: 'CDI',
    dateFinContrat: '',
    dateFinPeriodeEssai: '',
    dateDernierEntretienProfessionnel: '',
    dateDernierBilanSixAns: '', // posée à la clôture d'un entretien de type « bilan » (brief du 12/10/2026, C4)
    // §retour Betty du 17/09/2026 : dateDerniereVisiteMedicale (un champ unique, écrasé à chaque
    // visite, sans confirmation ni historique) remplacé par un vrai historique — voir
    // visitesMedicales ci-dessous et VISITES_MEDICALES_MIGRATION_FLAG (migration ponctuelle,
    // DB.getEmployees()). suiviMedicalType détermine la périodicité ET les options de conclusion
    // disponibles (seul le suivi renforcé produit un avis d'aptitude/inaptitude, voir
    // SUIVI_MEDICAL_RULES, app.js).
    suiviMedicalType: 'simple', // 'simple' | 'adapte' | 'renforce'
    // [{ id, date, type, conclusion, dateProchaineEcheance, contreVisite, amenagements, commentaire,
    //    pieceJointe, dateCreation, dateModification, auteurId }], le plus récent en premier à l'affichage.
    visitesMedicales: [],
    // §retour Betty du 22/09/2026 (point 3.2, "bloc Enfants") : [{ id, prenom, dateNaissance }] —
    // rien d'autre (minimisation des données : prénom + date de naissance suffisent à la seule règle
    // qui en a besoin aujourd'hui, la bonification "Enfant malade", voir getEnfantMaladeBonus
    // ci-dessous ; aussi prévu pour un futur congé de naissance/jours de garde, jamais un dossier
    // enfant complet). Accès aussi restreint que le Confidentiel (VOIR_INFOS_FINANCIERES, voir
    // renderEnfantsCard, app.js) : ce sont des données personnelles sur des tiers mineurs, pas
    // seulement sur le salarié lui-même.
    enfants: [],
    // Checklists d'intégration/de départ (demande du 18/08/2026) : [{ label, fait, dateFait }] —
    // copie du modèle de Paramètres au démarrage, jamais une référence live à ce modèle (voir
    // ensureOnboardingChecklist/startOffboardingChecklist, app.js). onboardingChecklist démarre dès
    // la création du salarié ; offboardingChecklist reste vide (absent des exports/impressions) tant
    // qu'il n'est pas explicitement déclenché depuis la fiche salarié.
    onboardingChecklist: [],
    offboardingChecklist: [],
    // Historique des avenants (demande du 18/08/2026) : [{ id, date, type, description, dateEnregistrement,
    // contratId, champModifie, nouvelleValeur }] — trace manuelle ("un avenant a été signé, voici ce
    // qu'il change"), pas une détection automatique des modifications de champs (aurait exigé
    // d'intercepter chaque chemin d'édition de la fiche pour un signal beaucoup plus bruyant que ce
    // qui compte réellement : les avenants formels, pas chaque correction de coquille). Voir
    // openAjouterAvenantModal (app.js).
    // §retour Betty du 19/09/2026 (point 1.3, "un avenant... ne modifie rien") : contratId/
    // champModifie/nouvelleValeur (les 3 derniers champs ci-dessus) restent optionnels — un avenant
    // "Autre" purement narratif n'en a pas besoin — mais quand ils sont fournis, DB.addAvenant
    // applique RÉELLEMENT le changement (sur l'employé ET sur le contrat visé), au lieu de rester un
    // texte sans effet. Voir aussi historiqueSalaire ci-dessous, alimenté automatiquement au passage
    // pour un avenant qui change le salaire (motifSalaire cite l'avenant) : les deux historiques,
    // jusqu'ici parallèles et sans lien, se recoupent enfin.
    avenants: [],
    // §retour Betty du 19/09/2026 (point 1.3, "intercalaire Contrat") : [{ id, dateDebut, dateFin,
    // typeContrat, tempsTravail, pourcentageActivite, horairesHebdo, forfait, salaireBrutMensuel,
    // dateCreation }] — une VRAIE suite de contrats successifs (voir DB.addContrat), jamais une
    // valeur unique écrasée à chaque changement (le défaut qu'elle a signalé : "pour deux CDD qui se
    // suivent, le second efface le premier"). Les champs à plat ci-dessus (typeContrat,
    // dateFinContrat, tempsTravail...) restent la source de vérité pour tout le reste de
    // l'application (paie estimée, effectifs, tickets restaurant, exports...) — DB.addContrat les
    // reporte automatiquement depuis le contrat le plus récent, pour ne jamais avoir à réécrire les
    // dizaines d'endroits qui les lisent déjà. dateEmbauche (ci-dessus, jamais dans un contrat)
    // reste elle aussi inchangée d'un contrat à l'autre : c'est ce qui permet à l'ancienneté
    // (calculée dessus) de continuer à s'accumuler sans interruption à travers un changement de
    // contrat, sans qu'aucun calcul existant n'ait besoin d'être réécrit.
    contrats: [],
    // §correctif audit du 23/08/2026 (§7.21) : périodes d'astreinte — [{ id, dateDebut, dateFin,
    // indemniteMontant, commentaire, interventions: [{id, date, heureDebut, heureFin, description}],
    // dateCreation }]. Même patron que avenants ci-dessus (champ sur l'employé, pas une table à part)
    // plutôt qu'une nouvelle table Supabase : employees_update (0002_rls_policies.sql) laisse déjà un
    // salarié modifier SA PROPRE ligne, ce qui suffit pour qu'il déclare lui-même une intervention sur
    // SA propre astreinte sans nouvelle policy à écrire. Voir openAjouterAstreinteModal (app.js).
    astreintes: [],
    // §retour Betty du 14/09/2026 (Planning point 4, "déclaration de disponibilités et de
    // contraintes") : récurrentes (par jour de semaine), pas des dates précises — [{ id, weekday,
    // heureDebut, heureFin, motif }]. Le planning signale (sans jamais bloquer, même logique que
    // les contrôles légaux) un quart posé sur une plage déclarée indisponible.
    indisponibilitesRecurrentes: [],
    // §retour Betty du 14/09/2026 (Congés, "délégation de validation") : [{ id, delegataireId,
    // dateDebut, dateFin, dateCreation }] — porté par CE manager (le délégant), jamais par le
    // délégataire. Voir isManagerOfEmployee (app.js), seul endroit qui les lit.
    delegations: [],

    tempsTravail: 'Temps plein',
    pourcentageActivite: 100,
    horairesHebdo: 35,
    forfait: 'Aucun',
    // §retour Betty du 18/09/2026 (point 2.3) : en "Forfait jours", le décompte se fait en jours
    // travaillés dans l'année, jamais en heures hebdomadaires (voir openEmployeeModal, qui bascule
    // l'affichage entre horairesHebdo et ce champ selon la valeur de `forfait`). 218 = plafond légal
    // par défaut (L3121-64), sauf accord collectif fixant un plafond différent.
    nombreJoursForfait: 218,
    // §retour Betty du 18/09/2026 (point 3) : régime RTT structuré (voir REGIME_RTT_OPTIONS, app.js)
    // à la place d'un ancien champ libre décoratif. nombreJoursRTTAnnuel ne sert qu'en régime
    // 'forfait_annuel' (nombre fixe propre à ce salarié) ; 'calcul_auto_forfait_jours' ne stocke
    // rien, la valeur est recalculée à l'affichage (voir calculerJoursRTTAutoForfaitJours).
    regimeRTT: 'aucun',
    nombreJoursRTTAnnuel: null,
    joursTravailles: ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven'],
    // Sprint SIRH premium §3 : horaires matin/après-midi, identiques chaque jour travaillé pour
    // l'instant (pas de variante par jour de la semaine — cf. renderPlanningHoraires).
    horaireMatinDebut: '09:00',
    horaireMatinFin: '12:00',
    horaireApresMidiDebut: '13:00',
    horaireApresMidiFin: '17:00',

    statut: 'Actif',
    dateDepart: '',
    // §retour Betty du 19/09/2026 (point 1.1, "date de départ et date de fin de contrat") : posé par
    // ensureContratsTermineDateDepartAutoDeduite (data.js) quand dateDepart vient d'être déduite
    // automatiquement de dateFinContrat (contrat CDD/Intérim/Stage arrivé à échéance sans départ
    // saisi) — jamais par une saisie manuelle. Efface au premier enregistrement de la fiche via le
    // formulaire (submitEmployeeForm, app.js) : rouvrir/réenregistrer la fiche vaut relecture humaine
    // du report automatique, que le report soit correct (contrat bien terminé) ou faux (contrat en
    // réalité renouvelé, à corriger avant de renregistrer). Voir getDataQualityIssues (app.js) pour
    // l'alerte tant que ce n'est pas fait.
    departAutoDeduit: false,
    archive: false,
    // §retour Betty du 11/09/2026 (point 4.3) : posé par anonymize_departed_employees() côté
    // serveur (0049_retention_anonymisation.sql), jamais par le client — juste lu ici pour adapter
    // l'affichage (voir personNameHtml/renderAvatar). Ne préjuge de rien côté formulaire d'édition :
    // une fiche anonymisée reste normalement en lecture, pas bloquée en écriture par ce champ seul.
    anonymise: false,
    dateAnonymisation: null,

    // Champs sensibles, réservés au Propriétaire, affichés uniquement si le réglage correspondant est activé
    salaireBrutMensuel: 0,
    // §retour Betty du 23/09/2026 : miroré depuis le contrat courant (voir champsContratAMirorerSurEmploye), même patron que salaireBrutMensuel.
    nombreMoisSalaire: 12,
    // §retour Betty du 14/09/2026 (Rémunération point 1) : [{ date, ancienMontant, nouveauMontant,
    // motif, auteurId }], alimenté automatiquement par updateEmployee dès que salaireBrutMensuel
    // change — jamais saisi à la main, jamais réécrit une fois consigné.
    historiqueSalaire: [],
    // Carrière hors entreprise saisie par le salarié (Ma retraite) : [{ id, employeur, dateDebut, dateFin, commentaire }].
    carriereExterne: [],
    // §retour Betty du 18/09/2026 (point 5) : obsolète pour une NOUVELLE saisie (remplacé par sexe,
    // ci-dessus, obligatoire et binaire) — conservé ici seulement pour qu'une fiche créée avant ce
    // changement garde sa valeur lisible (voir getSexe), jamais retiré, jamais réutilisé en écriture.
    genre: '',

    compteurs: {},
    ticketsAjustements: {}, // § CORRIGER_TICKETS_RESTAURANT : { 'AAAA-MM': delta }, voir calculateTicketsRestaurant()
    ticketsRegularisations: [], // Demande n° 23 du 20/11/2026 : décisions du RH sur le pointage, [{ id, source: 'AAAA-MM', ecartTraite, delta, appliqueAuMois, decision, par, le }]
    // §retour Betty du 14/09/2026 (Tickets restaurant point 3, "régularisation automatique du mois
    // précédent") : { 'AAAA-MM': nbTickets } — nombre de titres tel que calculé au moment où le
    // fichier de commande a été généré pour ce mois (voir enregistrerCommandeTickets). Si une
    // absence déclarée après coup change le calcul, comparer ce nombre au calcul actuel permet de
    // proposer automatiquement la correction plutôt que d'attendre qu'un humain remarque l'écart.
    ticketsCommandesEnregistrees: {},
    variablesPaie: {}, // Sprint SIRH premium §6 : { 'AAAA-MM': montant }, éléments variables de paie (primes...), saisie manuelle par mois, voir DB.ajusterVariablesPaie()
    // §retour Betty du 14/09/2026 (Pointeuse QR point 4) : { 'AAAA-MM': { statut, commentaire, date } } — voir DB.validerPointagesMensuels().
    pointageValidationsMensuelles: {},
    heuresSupplementaires: {}, // { 'AAAA-MM': heures }, heures supplémentaires du mois, saisie manuelle (voir DB.ajusterHeuresSupplementaires) ; le cumul sur l'année civile est comparé à settings.contingentAnnuelHeuresSup, voir getHeuresSupAnnee (app.js)
    // §retour QA du 26/08/2026 (point 7.21) : { 'AAAA-MM': heures } — heures de repos compensateur
    // PRISES ce mois-ci (saisie manuelle, même principe que heuresSupplementaires ci-dessus, aucun
    // module de pointage ne les détecte automatiquement). Le solde disponible se calcule en
    // combinant ce champ avec heuresSupplementaires × settings.tauxReposCompensateur, voir
    // getReposCompensateurSolde (app.js) — jamais stocké comme un solde à part, pour ne jamais
    // diverger silencieusement de son propre calcul si le taux de conversion change en cours de route.
    reposCompensateurPris: {},
    typesAbsenceDesactives: [], // Sprint SIRH premium SS1 : ids de types actifs/visibles au niveau entreprise
                                 // mais explicitement désactivés pour CE salarié (liste blanche par défaut : vide = tout ce que l'entreprise autorise)
    menusDesactives: [], // §retour du 21/08/2026 "pouvoir enlever l'accès à tous les menus" : clés NAV_ITEMS
                          // (app.js) explicitement retirées de la navigation de CE salarié, en plus de ce que
                          // son rôle/ses permissions/les modules souscrits par l'entreprise autoriseraient déjà
                          // normalement (liste blanche par défaut : vide = tout ce que son rôle autorise) —
                          // voir baseNavItemsForRole/navItemsForRole/renderMenusAutorisesCard (app.js)
    dateCreation: null,
    dateModification: null,

    // Accès / rôle (simulation navigateur — voir l'avertissement sur ROLES)
    role: 'salarie',
    motDePasse: '',
    tentativesEchouees: 0,
    verrouille: false,
    resetToken: null,
    permissionsOverrides: {} // surcharges individuelles §8, voir hasPermission()
  };
}

/** Une entreprise peut avoir plusieurs établissements (§12) ; chaque salarié est rattaché à l'un
 * d'eux (employee.etablissementId). Un seul établissement peut être `principal` à la fois — voir
 * DB.addEtablissement/updateEtablissement, qui maintiennent cette contrainte. */
function makeEmptyEtablissement() {
  return {
    id: null,
    nom: '',
    codeInterne: '',
    adresse: '',
    codePostal: '',
    ville: '',
    pays: 'France',
    email: '',
    telephone: '',
    responsableId: null,
    principal: false,
    actif: true
  };
}

/** Un service regroupe plusieurs équipes ; chaque équipe peut avoir un ou plusieurs managers. */
function makeEmptyService() {
  return { id: null, nom: '', equipes: [] };
}

/** Catégorie de salarié (cadre/non-cadre, ou toute autre catégorisation RH propre à l'entreprise) —
 * §10 sprint amélioration : remplace le simple statutPro (texte libre, jamais lu par aucune règle)
 * par une vraie petite entité référençable par id, pour que les règles d'éligibilité de congé
 * (§3), les jours fériés/fermetures par catégorie (§8/§9) puissent s'y accrocher de façon stable
 * (insensible à un renommage, contrairement à un rapprochement par texte). Vit dans
 * settings.categoriesSalarie (voir migrateCategoriesSalarieFromStatutPro ci-dessous) — pas de
 * nouvelle table Supabase, synchronisée avec le reste des réglages (pushSettings). */
function makeEmptyCategorieSalarie() {
  return { id: null, nom: '', description: '', ordre: 0 };
}

/** Migration de compatibilité — appelée depuis settingsRepository.getSettings() (donc pour TOUTE
 * entreprise, qu'elle vienne du cache local de démo ou de Supabase, contrairement aux migrateXxx(company)
 * historiques ci-dessous qui ne s'appliquent qu'au chemin de démo locale via DB.init()). Ne mute et
 * ne persiste rien : calcule à la volée, à chaque lecture, les catégories à partir des valeurs
 * distinctes de statutPro déjà utilisées par les salariés de l'entreprise, UNIES avec le socle
 * standard (DEFAULT_SETTINGS.statutsPro). §correctif retour QA du 27/08/2026 ("le statut « cadre »
 * n'apparaît pas dans la liste déroulante") : ne partir QUE des statutPro déjà utilisés rendait
 * invisible une catégorie standard et légitime tant qu'aucun salarié ne l'avait encore, ce qui est
 * absurde pour "Cadre" (justement ce qu'on veut pouvoir choisir en créant un NOUVEAU salarié). Le
 * socle standard est toujours présent ; un statutPro déjà en usage mais hors socle (personnalisation
 * de l'entreprise) s'ajoute en plus, jamais remplacé. Idempotent et sans effet dès que
 * settings.categoriesSalarie existe réellement (tableau non vide). */
function deriveCategoriesSalarieFromStatutPro(employees) {
  const used = (employees || []).map(e => (e.statutPro || '').trim()).filter(Boolean);
  const noms = [...new Set([...DEFAULT_SETTINGS.statutsPro, ...used])];
  return noms.map((nom, i) => ({ id: generateId('cat'), nom, description: '', ordre: i }));
}

/** categorieSalarieId n'est jamais rétro-écrit sur les fiches salarié existantes (éviterait une
 * réécriture en masse de potentiellement centaines de fiches) — calculé à la volée à partir de
 * l'ancien statutPro (dont le nom correspond exactement à une catégorie migrée, voir ci-dessus) tant
 * qu'une vraie sélection n'a pas été faite dans le nouveau champ du formulaire salarié. */
function getEffectiveCategorieSalarieId(employee, categoriesSalarie) {
  if (employee.categorieSalarieId) return employee.categorieSalarieId;
  const match = (categoriesSalarie || []).find(c => c.nom === (employee.statutPro || '').trim());
  return match ? match.id : null;
}

/** Retour du 16/11/2026 (« doublon entre la catégorie de salarié et le statut ») : le statut cadre / non-cadre se déduit désormais de la catégorie de
 * salarié quand elle est sans ambiguïté (Cadre et Dirigeant : cadre ; Non cadre et Agent de maîtrise : non-cadre). Une catégorie personnalisée n'a pas de
 * correspondance fiable : la case « Statut cadre » du contrat reste alors modifiable. Une seule source, donc plus d'incohérence possible à l'affichage. */
const STATUT_CADRE_PAR_CATEGORIE = { 'cadre': true, 'dirigeant': true, 'non cadre': false, 'non-cadre': false, 'agent de maîtrise': false };

function getStatutCadreParCategorie(employee, categoriesSalarie) {
  const categories = categoriesSalarie || DB.getSettings().categoriesSalarie || [];
  const id = getEffectiveCategorieSalarieId(employee, categories);
  const categorie = categories.find(c => c.id === id);
  const nom = ((categorie && categorie.nom) || employee.statutPro || '').trim().toLowerCase();
  return Object.prototype.hasOwnProperty.call(STATUT_CADRE_PAR_CATEGORIE, nom) ? STATUT_CADRE_PAR_CATEGORIE[nom] : null;
}

function getStatutCadreEffectif(employee, categoriesSalarie) {
  const deduit = getStatutCadreParCategorie(employee, categoriesSalarie);
  return deduit === null ? Boolean(employee.statutCadre) : deduit;
}

function makeEmptyEquipe() {
  return { id: null, nom: '', managerIds: [] };
}

/** Catalogue de services/équipes par défaut, alignés sur les équipes des salariés de démonstration. */
function seedServices() {
  return [
    { id: generateId('svc'), nom: 'Direction', equipes: [{ id: generateId('eq'), nom: 'Direction générale', managerIds: [] }] },
    { id: generateId('svc'), nom: 'RH', equipes: [{ id: generateId('eq'), nom: 'Ressources humaines', managerIds: [] }] },
    { id: generateId('svc'), nom: 'Comptabilité', equipes: [{ id: generateId('eq'), nom: 'Finance', managerIds: [] }] },
    { id: generateId('svc'), nom: 'Commercial', equipes: [{ id: generateId('eq'), nom: 'Commerce', managerIds: [] }] },
    { id: generateId('svc'), nom: 'Production', equipes: [] },
    { id: generateId('svc'), nom: 'IT', equipes: [{ id: generateId('eq'), nom: 'Développement', managerIds: [] }] },
    { id: generateId('svc'), nom: 'Support client', equipes: [{ id: generateId('eq'), nom: 'Support', managerIds: [] }] }
  ];
}

function generateId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/** §retour Betty du 17/09/2026 ("la mise en forme des noms") : nom de famille toujours tout en
 * majuscules, accents conservés (toLocaleUpperCase('fr-FR') convertit correctement é -> É, jamais
 * une simple bascule ASCII qui les perdrait). Appelée depuis DB.addEmployee/updateEmployee (donc
 * couvre déjà la création manuelle, l'import Excel et la conversion d'une candidature, qui passent
 * tous par ces deux fonctions) et depuis bindCandidatureFormEvents (app.js) pour le formulaire
 * public lui-même. */
/** Espaces multiples fusionnés, tirets spéciaux (insécable U+2011, demi-cadratin...) ramenés au tiret normal —
 * typiques d'un copier-coller depuis un document (brief du 12/10/2026, A5). */
function nettoyerNomSaisi(valeur) {
  return String(valeur).replace(/[\u2010\u2011\u2012\u2013]/g, '-').replace(/\s+/g, ' ').trim();
}

function formatNomFamille(nom) {
  if (!nom) return nom;
  return nettoyerNomSaisi(nom).toLocaleUpperCase('fr-FR');
}

/** Majuscule en première lettre de chaque "mot", un mot commençant après un espace, un tiret ou une
 * apostrophe (courbe ’ ou droite ') — "Marie-Caroline", "Jean Pierre", "N'Golo" respectent tous
 * cette même règle. Reste en minuscules ailleurs (accents conservés par le même mécanisme locale
 * que formatNomFamille), y compris si la saisie d'origine était tout en majuscules. */
function formatPrenom(prenom) {
  if (!prenom) return prenom;
  return nettoyerNomSaisi(prenom).toLocaleLowerCase('fr-FR').replace(/(^|[\s\-'’])(\p{L})/gu, (match, sep, letter) => sep + letter.toLocaleUpperCase('fr-FR'));
}

/** §retour Betty du 18/09/2026 (point 5, postes) : dérive masculin/féminin à partir d'un intitulé au
 * point médian ("Commercial·e", "Directeur·rice général·e"). MEILLEUR EFFORT, pas une grammaire
 * française complète (irrégulière par nature : "développeur·se" -> "développeuse" ne se déduit pas
 * de la même façon que "commercial·e" -> "commerciale") : les 2 suffixes standards -rice/-se qui
 * remplacent une terminaison -eur sont gérés explicitement (accord·e -teur/-trice, -eur/-euse), tout
 * le reste (le cas le plus courant) par simple concaténation. Le résultat reste TOUJOURS modifiable
 * à la main dans Paramètres > Référentiels > Postes : ce n'est qu'un point de départ, jamais une
 * vérité figée.
 */
function parsePosteGenre(posteNeutre) {
  const segments = String(posteNeutre || '').split(/(\S+·\S+)/g);
  let masculin = '', feminin = '';
  segments.forEach(seg => {
    const m = seg.match(/^(\S*?)·(\S+)$/);
    if (!m) { masculin += seg; feminin += seg; return; }
    const [, racine, suffixe] = m;
    masculin += racine;
    if (suffixe === 'rice' && racine.toLowerCase().endsWith('eur')) feminin += racine.slice(0, -3) + 'rice';
    else if (suffixe === 'se' && racine.toLowerCase().endsWith('eur')) feminin += racine.slice(0, -1) + 'se';
    else feminin += racine + suffixe;
  });
  return { masculin: masculin.trim(), feminin: feminin.trim() };
}

/** §retour Betty du 19/09/2026 (revue de la livraison, point 2, "ne pas accorder reste sans effet
 * sur les postes") : accordait jusqu'ici directement sur getSexe (état civil), sans jamais consulter
 * la civilité D'USAGE (getCiviliteAffichee ci-dessus) — un salarié ayant explicitement choisi
 * "ne pas accorder" voyait quand même "Commercial·e" accordé au masculin/féminin sur son certificat
 * de travail et l'organigramme, exactement le cas que ce champ existe pour couvrir. Même priorité que
 * getCiviliteAffichee : civilite explicite (Monsieur/Madame) d'abord, forme neutre si "ne_pas_accorder",
 * repli sur le sexe à l'état civil UNIQUEMENT si la civilité n'a jamais été renseignée. employee.poste
 * (la forme neutre) reste la SEULE valeur stockée sur le salarié, jamais réécrite : ceci ne change que
 * l'AFFICHAGE, jamais les données. */
function getPosteAccorde(employee, settings) {
  const neutre = employee && employee.poste;
  if (!neutre) return '';
  const entree = ((settings && settings.postes) || []).find(p => p.neutre === neutre);
  if (!entree) return neutre;
  if (employee.civilite === 'Monsieur') return entree.masculin || neutre;
  if (employee.civilite === 'Madame') return entree.feminin || neutre;
  if (employee.civilite === 'ne_pas_accorder') return neutre;
  const sexe = getSexe(employee);
  if (sexe === 'Homme') return entree.masculin || neutre;
  if (sexe === 'Femme') return entree.feminin || neutre;
  return neutre;
}

/** §retour Betty du 28/09/2026 ("on rentre la civilité donc tu peux mettre des propositions de
 * postes en fonction du genre") : même priorité/logique que getPosteAccorde ci-dessus (civilité
 * d'usage d'abord, "ne pas accorder" -> forme neutre, repli sur le sexe à l'état civil), mais
 * appliquée à UNE entrée du référentiel plutôt qu'à employee.poste — sert à afficher des libellés de
 * liste déroulante déjà accordés (ex. "Directrice générale" pour Madame) pendant la saisie du
 * poste, jamais à changer ce qui est réellement stocké (toujours entree.neutre, voir son usage dans
 * openEmployeeModal). */
function libellePosteAccordePourCivilite(entree, civilite, sexe) {
  if (civilite === 'Monsieur') return entree.masculin || entree.neutre;
  if (civilite === 'Madame') return entree.feminin || entree.neutre;
  if (civilite === 'ne_pas_accorder') return entree.neutre;
  if (sexe === 'Homme') return entree.masculin || entree.neutre;
  if (sexe === 'Femme') return entree.feminin || entree.neutre;
  return entree.neutre;
}

/** Calcule une ancienneté lisible ("3 ans, 2 mois") à partir d'une date d'embauche. */
function calculateAnciennete(dateEmbauche) {
  if (!dateEmbauche) return '—';
  const start = parseISODateLocal(dateEmbauche);
  const now = new Date();
  if (Number.isNaN(start.getTime()) || start > now) return '—';

  let years = now.getFullYear() - start.getFullYear();
  let months = now.getMonth() - start.getMonth();
  if (now.getDate() < start.getDate()) months -= 1;
  if (months < 0) { years -= 1; months += 12; }

  const parts = [];
  if (years > 0) parts.push(`${years} an${years > 1 ? 's' : ''}`);
  parts.push(`${months} mois`);
  return parts.join(', ');
}

/** §retour Betty du 22/09/2026 (revue de bugs) : extrait de calculateAge (âge à AUJOURD'HUI,
 * l'immense majorité des appelants) pour être réutilisable avec une date de référence différente —
 * getEnfantMaladeBonus réimplémentait le même calcul en double plutôt que de le réutiliser, un
 * futur correctif (année bissextile, fuseau...) n'aurait alors profité qu'à l'un des deux. */
function calculateAgeAt(dateNaissance, refDate) {
  if (!dateNaissance) return null;
  const birth = parseISODateLocal(dateNaissance);
  if (Number.isNaN(birth.getTime())) return null;
  let age = refDate.getFullYear() - birth.getFullYear();
  const monthDiff = refDate.getMonth() - birth.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && refDate.getDate() < birth.getDate())) age -= 1;
  return age;
}

function calculateAge(dateNaissance) {
  return calculateAgeAt(dateNaissance, new Date());
}

/** §correctif date/fuseau (bug sweep du 19/08/2026) : appelée à la fois avec des dates pures
 * ("2026-08-19", ex. date de naissance/embauche — aucune notion d'heure, ne doit JAMAIS être
 * réinterprétée en UTC sous peine de décalage d'un jour dans les fuseaux derrière UTC comme les
 * DOM-TOM) et avec des horodatages complets (ex. dateCreation d'un ticket/document, qui EUX
 * doivent bien s'afficher dans le jour calendaire local du fuseau du lecteur). Distingue les deux
 * plutôt que de traiter systématiquement l'argument comme un horodatage UTC. */
function formatDate(isoDate) {
  if (!isoDate) return '—';
  const d = /^\d{4}-\d{2}-\d{2}$/.test(isoDate) ? parseISODateLocal(isoDate) : new Date(isoDate);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('fr-FR');
}

function formatDateTime(isoDate) {
  if (!isoDate) return '—';
  const d = new Date(isoDate);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleDateString('fr-FR') + ' ' + d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
}

/** Formats français centralisés (§17 du cahier des charges) : virgule décimale, espace des milliers,
 * jamais de point décimal visible. Toute nouvelle valeur numérique affichée doit passer par l'une de
 * ces fonctions plutôt que par un `.toFixed()`/`${x}` manuel dans une vue. */
function formatNumberFR(value, decimals = 2) {
  const n = Number(value);
  if (value === null || value === undefined || Number.isNaN(n)) return '—';
  return n.toLocaleString('fr-FR', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function formatCurrencyFR(value) {
  const n = Number(value);
  if (value === null || value === undefined || Number.isNaN(n)) return '—';
  return `${formatNumberFR(n, 2)} €`;
}

/** maxDecimals borne le nombre de décimales affichées SANS forcer de zéros inutiles
 * (100 -> "100 %", 5.5 -> "5,5 %", 2.1 -> "2,1 %" avec maxDecimals=1). */
function formatPercentFR(value, maxDecimals = 1) {
  const n = Number(value);
  if (value === null || value === undefined || Number.isNaN(n)) return '—';
  return `${n.toLocaleString('fr-FR', { minimumFractionDigits: 0, maximumFractionDigits: maxDecimals })} %`;
}

/** unit reste l'abréviation "j" utilisée dans toute l'appli (cf. §16 pour le libellé complet
 * "jour"/"jours", non appliqué ici — question de formulation distincte, pas encore tranchée). */
function formatDurationFR(value, unit = 'j') {
  const n = Number(value);
  if (value === null || value === undefined || Number.isNaN(n)) return '—';
  return `${formatNumberFR(n, 2)} ${unit}`;
}

function getInitials(prenom, nom) {
  const a = (prenom || '').trim().charAt(0);
  const b = (nom || '').trim().charAt(0);
  return (a + b).toUpperCase() || '?';
}

/** Palette d'avatars façon Slack/Trello (§passe couleur "premium ++, pas que les boutons" du
 * 21/08/2026) — une couleur stable par personne (hachage simple du nom complet, jamais aléatoire :
 * la même personne garde toujours la même couleur d'un rendu à l'autre) plutôt qu'un avatar marine
 * unique partout, pour que les listes de salariés/l'organigramme/les notifications donnent une vraie
 * impression de variété plutôt qu'une app en deux tons. Voir .avatar-color-0..6 (style.css) pour les
 * paires fond/texte, tenues à l'écart des teintes déjà prises par le sens fonctionnel (succès/alerte/
 * danger/info/marine/or). */
const AVATAR_COLOR_COUNT = 7;
function getAvatarColorClass(prenom, nom) {
  const name = `${prenom || ''}${nom || ''}`;
  let hash = 0;
  for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) >>> 0;
  return `avatar-color-${hash % AVATAR_COLOR_COUNT}`;
}

// ---------------------------------------------------------------------------
// Congés — modèle de données
// ---------------------------------------------------------------------------

/** Structure complète d'un type de congé paramétrable. */
function makeEmptyLeaveType() {
  return {
    id: null,
    ordre: 0,
    actif: true,
    categorie: 'conge', // 'conge' (§14 : CP/RTT/ancienneté) | 'autre' (§15 : maladie, maternité, etc.)
    nom: '',
    icone: '🏖️',
    couleur: '#4f46e5',
    description: '',
    nombreAnnuel: 0,
    illimite: false,
    acquisition: 'Annuelle', // 'Mensuelle' | 'Annuelle' | 'Illimitée'
    paye: true,
    justificatifObligatoire: false,
    // Chaîne de validation ordonnée, ex. ['manager','rh'] ou ['rh'] ou ['manager','proprietaire'] ou [] (aucune validation).
    // Paramétrable par type de congé ; DEFAULT_SETTINGS.workflowCongesDefault sert de modèle pour un nouveau type.
    workflow: ['manager'],
    // §retour QA du 26/08/2026 (point 6.7) : par étape (clé = index dans `workflow`, en texte —
    // ex. "0", "1"), une liste de salariés désignés nommément qui REMPLACE la résolution par rôle
    // pour cette étape précise (ex. "Manager" en théorie, mais en pratique toujours untel et untel).
    // {} = comportement historique, résolution par rôle sur toutes les étapes. Une étape non
    // présente ici (ou avec un tableau vide) reste résolue par rôle. Voir resolveWorkflowWithFallback
    // et isCurrentWorkflowStepFor (app.js) : lisible par tout salarié de l'entreprise sans risque —
    // ce n'est qu'une liste d'ids déjà choisis par un RH/Propriétaire, jamais une question
    // d'énumération d'employés filtrée par rôle comme l'était l'ancien hasEligibleValidatorForStep.
    workflowValidatorOverrides: {},
    saisiParSalarie: true, // §15 : "saisi par le salarié" vs "saisi uniquement par les RH" (ex. arrêts maladie, §24)
    visibleSalarie: true,
    visibleRH: true,
    autoriserDemiJournee: true,
    autoriserPlusieursDemandes: true,
    deduireCompteur: true,
    // deduireRTT/deduireCP : anciens champs (§14), conservés en lecture pour compatibilité (voir
    // getLeaveBalance) mais plus jamais écrits depuis le formulaire — remplacés par
    // compteurPartageAvecId (référence stable par id, voir §3 sprint amélioration).
    deduireRTT: false,
    deduireCP: false,
    compteurPartageAvecId: null,
    // Règles d'éligibilité (§3 sprint amélioration) — tableau vide = ouvert à tous les salariés
    // (comportement d'avant ce champ, inchangé). Voir RULE_CRITERIA/isLeaveTypeEligibleForEmployee.
    regles: [],
    // Clôture de compteur + report (§5 sprint amélioration) — dateClotureCompteur au format 'MM-JJ'
    // (ex. '05-31'), null = une seule période continue depuis l'embauche (comportement actuel).
    dateClotureCompteur: null,
    reportCompteur: 'aucun', // 'aucun' | 'limite' | 'illimite'
    reportLimiteJours: null,
    // §correctif audit du 23/08/2026 (§7.15) : même format MM-JJ que dateClotureCompteur — date
    // limite, DANS la nouvelle période, avant laquelle le report doit être consommé. null = pas
    // d'échéance (comportement actuel, le report reste disponible toute la période). Voir la
    // section "report" de getLeaveBalance (data.js) pour le calcul de la part perdue.
    dateLimiteReportMMJJ: null,
    // §correctif audit du 23/08/2026 (§7.8) : délai de prévenance — nombre minimum de jours entre
    // la saisie et la date de départ. null/0 = pas de délai (comportement actuel). 'alerte' informe
    // sans empêcher l'envoi, 'blocage' empêche la soumission (voir submitLeaveRequestForm, app.js).
    delaiPrevenanceJours: null,
    delaiPrevenanceMode: 'alerte', // 'alerte' | 'blocage'
    // §correctif audit du 23/08/2026 (§7.9) : 'ouvres' (défaut, comportement historique — le rythme
    // réel du salarié) ou 'ouvrables' (tous les jours sauf dimanche, notion légale utilisée pour
    // les congés payés — 30 jours ouvrables = 25 jours ouvrés). Voir computeWorkingDays (data.js).
    uniteDecompte: 'ouvres', // 'ouvres' | 'ouvrables'
    // §correctif audit du 23/08/2026 (§7.18) : paliers d'ancienneté dans UN SEUL type plutôt que 4
    // types distincts avec 4 règles d'éligibilité (lourd à paramétrer, illisible pour le salarié —
    // 4 lignes de compteur pour une seule réalité). [] = pas de palier, nombreAnnuel s'applique tel
    // quel (comportement actuel). Non vide : le palier le plus haut ATTEINT REMPLACE nombreAnnuel
    // (ce n'est pas cumulatif — "+2 jours à 10 ans" veut dire 2 jours au total, pas 1+2). Voir
    // resolveAncienneteAcquisAnnuel plus bas.
    paliersAnciennete: [], // [{ ancienneteMin: 5, jours: 1 }, ...] triés croissants par ancienneteMin
    // §correctif audit du 23/08/2026 (§7.17) : jours de fractionnement — règle supplétive française
    // (L3141-23) : +1 jour si 3 à 5 jours du congé principal sont pris hors du 1er mai-31 octobre,
    // +2 jours si 6 ou plus. Beaucoup d'accords l'écartent — interrupteur explicite, faux par défaut.
    // N'a d'effet que si dateClotureCompteur est renseigné (voir la section "report" de
    // getLeaveBalance, data.js, où le calcul est fait — même dépendance que le report lui-même).
    fractionnementActif: false,
    exportPaie: true,
    // §correctif retour QA du 27/08/2026 (point 2.4, confirmé par l'expert-comptable de l'entreprise) :
    // 'proportionnelle' (défaut, comportement historique) réduit l'acquisition au pourcentage
    // d'activité — correct pour un type sans réponse explicite, mais confirmé À TORT pour les congés
    // payés : la loi acquiert les CP en jours par mois travaillé, sans proratisation selon la durée
    // du travail (seul le décompte à la consommation doit refléter le temps partiel, jamais
    // l'acquisition). 'aucune' (CP) : acquisition toujours pleine, quel que soit le temps de travail.
    // 'exclu' (RTT) : nulle pour tout salarié à moins de 100 % — un temps partiel ne dépasse jamais
    // 35h/semaine par définition, donc n'a droit à aucun RTT (pas juste "moins"). Voir
    // resolveProratisationTempsPartiel (identifie CP/RTT par nom, comme deduireRTT/deduireCP déjà
    // existants) et calculateAcquisition.
    proratisationTempsPartiel: 'proportionnelle',
    // §correctif retour QA du 27/08/2026 (point 7.16, confirmé par l'expert-comptable : "ça dépend
    // des congés, il faut pouvoir le changer") : jusqu'ici l'acquisition ne dépendait QUE du temps
    // écoulé depuis l'embauche — un salarié en congé sabbatique ou en congé parental de 6 mois
    // continuait d'acquérir des CP comme s'il travaillait. Coché sur CE type d'ABSENCE (ex. "Sans
    // solde"), une demande validée de ce type suspend l'acquisition de TOUS les compteurs pendant sa
    // durée (voir calculateAcquisition/joursSuspendusAcquisition) — jamais coché par défaut,
    // volontairement : contrairement à proratisationTempsPartiel ci-dessus, l'expert-comptable n'a
    // PAS donné de liste "ceci suspend, cela non" (maternité = travail effectif, sabbatique = non,
    // mais rien de plus précis) — deviner un défaut par type serait aussi risqué que ce qu'on corrige.
    // Coché à la main, type par type, par l'entreprise.
    suspendAcquisitionAutresCompteurs: false,
    // Revue du 09/12/2026, demandes 16 et 24 : un seul type (ex. RTT) avec un sous-compteur par année d'acquisition. Chaque année garde son acquis, ses jours pris et son restant ;
    // les jours pris consomment d'abord l'année la plus ancienne encore utilisable (premier entré, premier sorti). `utilisableJusquauMMJJ` (MM-JJ de l'année SUIVANTE, ex. '01-08')
    // prolonge la période d'utilisation d'une année au-delà du 31/12 ; vide = jusqu'au 31/12 de l'année d'acquisition. Sans effet si le type a une clôture de compteur.
    sousCompteursAnnuels: false,
    utilisableJusquauMMJJ: null,
    // §retour Betty du 22/09/2026 (défaut 1.2, "les droits annuels sont affichés au prorata du temps
    // écoulé") : jusqu'ici calculateAcquisition appliquait le MÊME prorata temps-écoulé à tout type
    // en acquisition 'Annuelle', qu'il s'agisse de congés payés/ancienneté (qui s'acquièrent
    // réellement avec le temps de travail) ou d'événements familiaux/enfant malade/formation (des
    // droits légalement OUVERTS EN TOTALITÉ dès le premier jour de la période, jamais accumulés).
    // 'progressive' (défaut, comportement historique, correct pour CP/RTT/ancienneté) applique le
    // prorata temps écoulé ; 'ouverte' (événements familiaux, voir seedLeaveTypes) le désactive —
    // seul l'écoulement du temps change, jamais le prorata temps partiel (proratisationTempsPartiel
    // ci-dessus) ni la suspension (suspendAcquisitionAutresCompteurs), deux questions distinctes.
    natureAcquisition: 'progressive' // 'progressive' | 'ouverte'
  };
}

/** Catalogue extensible des critères d'éligibilité disponibles pour un type de congé (§3 sprint
 * amélioration) — même esprit que PERMISSIONS/IMPORT_EMPLOYEE_FIELD_ALIASES : un seul endroit à
 * étendre pour ajouter un nouveau critère, sans toucher au moteur d'évaluation lui-même. */
const RULE_CRITERIA = {
  anciennete: { label: 'Ancienneté (années)', valueType: 'number', operators: ['>=', '<='] },
  categorieSalarieId: { label: 'Catégorie de salarié', valueType: 'categorieSalarie', operators: ['in'] },
  etablissementId: { label: 'Établissement', valueType: 'etablissement', operators: ['in'] },
  typeContrat: { label: 'Type de contrat', valueType: 'typeContrat', operators: ['in'] }
};

/** Un type sans règle reste ouvert à tous (comportement d'avant l'existence de ce champ). Toutes
 * les règles d'un type doivent être vraies (ET logique) pour que l'employé y soit éligible. */
function isLeaveTypeEligibleForEmployee(employee, leaveType, categoriesSalarie) {
  const regles = leaveType.regles || [];
  if (!regles.length) return true;
  return regles.every(regle => {
    switch (regle.critere) {
      case 'anciennete': {
        if (!employee.dateEmbauche) return false;
        // §correctif audit du 01/09/2026 : recalculait "à la main" avec new Date(employee.dateEmbauche),
        // qui parse une date "AAAA-MM-JJ" en minuit UTC (voir parseISODateLocal) — décalage silencieux
        // d'quelques heures pour toute entreprise dans un fuseau différent (DOM-TOM notamment),
        // donnant une éligibilité anticipée ou retardée d'anciennete autour de la date anniversaire.
        // Réutilise désormais calculateAncienneteYears, la même fonction que le reste du fichier
        // utilise déjà pour tout calcul d'ancienneté — jamais deux conventions différentes pour la
        // même notion.
        const years = calculateAncienneteYears(employee);
        return regle.operateur === '>=' ? years >= Number(regle.valeur) : years <= Number(regle.valeur);
      }
      case 'categorieSalarieId':
        return (regle.valeur || []).includes(getEffectiveCategorieSalarieId(employee, categoriesSalarie));
      case 'etablissementId':
        return (regle.valeur || []).includes(employee.etablissementId);
      case 'typeContrat':
        return (regle.valeur || []).includes(employee.typeContrat);
      default:
        return true;
    }
  });
}

/** Structure complète d'une demande de congé. */
function makeEmptyLeaveRequest() {
  return {
    id: null,
    employeeId: null,
    typeId: null,
    dateDebut: '',
    dateFin: '',
    demiJournee: null, // null | 'matin' | 'apres-midi', seulement si dateDebut === dateFin
    // §correctif audit du 23/08/2026 (§7.12) : demi-journée sur une période de plusieurs jours
    // (voir computeWorkingDays) — jamais renseignés en même temps que demiJournee ci-dessus.
    demiJourneeDebut: null, // null | 'apres-midi'
    demiJourneeFin: null, // null | 'matin'
    nbJours: 0,
    commentaire: '',
    justificatif: null, // { nom, dataUrl } | null
    statut: 'En attente', // 'En attente' | 'Validé' | 'Refusé' | 'Annulé'
    workflow: [], // copie de la chaîne du type au moment de la demande (les changements ultérieurs du type ne l'affectent pas)
    // §retour QA du 26/08/2026 (point 6.7) : copie de leaveType.workflowValidatorOverrides, réindexée
    // sur CE workflow (voir resolveWorkflowWithFallback) — même logique de snapshot que `workflow`
    // ci-dessus, pour la même raison (un changement ultérieur du type ne doit jamais affecter une
    // demande déjà créée).
    workflowValidatorOverrides: {},
    etapeIndex: -1, // index dans workflow ; -1 = terminé
    historique: [],
    // §correctif audit du 23/08/2026 (§7.5) : non-null seulement pour une demande générée
    // automatiquement par une fermeture d'entreprise imposée (voir applyFermetureDecompte) — permet
    // de la retrouver/l'annuler si la fermeture est ensuite modifiée ou supprimée, sans jamais
    // confondre une fermeture avec un congé posé normalement par le salarié.
    fermetureId: null,
    // §retour Betty du 11/09/2026 (point 4.1, "arrêts de travail") : renseigné uniquement quand
    // leaveType est un arrêt (voir isArretTravailType) — { typeArret, subrogation }. PAS de calcul
    // d'indemnités journalières/carence ici (chantier à part, demande un chiffrage séparé selon
    // Betty elle-même) : juste de quoi éviter qu'un prospect ne voie rien du tout sur ce sujet, et
    // préparer les données pour l'attestation de salaire (voir openAttestationSalaireModal, app.js).
    arretTravail: null,
    // §retour Betty du 14/09/2026 (Congés, "rappel au retour + visite médicale") : renseigné une
    // fois la visite de reprise (Code du travail, obligatoire après certains arrêts) confirmée
    // faite pour CETTE absence précise — voir DB.marquerVisiteRepriseEffectuee, getVisitesRepriseAFaire
    // (app.js). Distinct de employee.visitesMedicales (suivi périodique, sans rapport avec une
    // absence donnée) : les deux obligations ne se confondent jamais entre elles.
    visiteRepriseDate: null,
    dateCreation: null,
    dateModification: null
  };
}

/** Structure complète d'une demande de télétravail (chaîne de validation paramétrable par l'entreprise). */
function makeEmptyTeleworkRequest() {
  return {
    id: null,
    employeeId: null,
    dateDebut: '',
    dateFin: '',
    nbJours: 0,
    commentaire: '',
    statut: 'En attente', // 'En attente' | 'Validé' | 'Refusé' | 'Annulé'
    workflow: [],
    etapeIndex: -1,
    historique: [],
    dateCreation: null,
    dateModification: null
  };
}

/** Structure complète d'une note de frais. */
function makeEmptyExpense() {
  return {
    id: null,
    employeeId: null,
    categorie: '',
    date: '',
    libelle: '',
    montantTTC: 0,
    tauxTVA: 20,
    kilometrage: null, // { distanceKm, puissanceFiscale } | null, renseigné pour la catégorie "Kilométrique"
    justificatif: null, // { nom, dataUrl } | null
    // §retour Betty du 14/09/2026 (Notes de frais point 5, "note de frais groupée") : null tant que
    // cette note n'appartient à aucun dossier — voir expenseDossierRepository/DB.creerDossierFrais.
    dossierId: null,
    commentaire: '',
    statut: 'En attente', // 'En attente' | 'Remboursé' | 'Refusé' | 'Annulé'
    workflow: [], // ex. ['manager','comptabilite'], copié depuis settings.workflowFrais à la création
    etapeIndex: -1,
    historique: [],
    dateCreation: null,
    dateModification: null,
    // §retour Betty du 07/09/2026 (point 7) : nul tant que personne n'a confirmé le paiement réel —
    // voir markExpensePaid. "Remboursé" (statut) reste la fin du circuit de VALIDATION, pas du virement.
    datePaiement: null
  };
}

/** Une ligne de relevé bancaire importée (§retour Betty du 14/09/2026, Notes de frais point 2,
 * "rapprochement bancaire") — voir DB.importerReleveBancaire. montant toujours positif (valeur
 * absolue), le sens débit/crédit du fichier d'origine n'étant pas conservé : seul le montant compte
 * pour le rapprochement face à une note de frais (elle aussi toujours positive). */
function makeEmptyReleveLigne() {
  return { id: null, date: '', libelle: '', montant: 0, statut: 'non_rapproche', expenseId: null, dateImport: null };
}

/** Accepte 'JJ/MM/AAAA' (export bancaire français le plus courant) et 'AAAA-MM-JJ' (déjà
 * normalisé) — renvoie null pour tout le reste plutôt que de deviner un format ambigu. */
function normaliserDateReleve(str) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const m = str.match(/^(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})$/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return null;
}

/** Structure complète d'un document du coffre-fort RH d'un salarié. */
function makeEmptyDocument() {
  return {
    id: null,
    employeeId: null,
    categorie: '',
    nom: '',
    dateExpiration: '', // optionnel, utilisé pour les alertes d'échéance (permis, CNI, visite médicale...)
    fichier: null, // { nom, dataUrl } | null
    // §retour Betty du 14/09/2026 (Module RH point 4, "accusé de lecture") : un document remis au
    // salarié (règlement intérieur, note de service...) peut exiger sa confirmation de prise de
    // connaissance — accuseLectureAt/accuseLecturePar restent null tant que LE SALARIÉ CONCERNÉ
    // lui-même (jamais un tiers, voir confirmerAccuseLectureDocument, app.js) ne confirme.
    accuseLectureRequis: false,
    accuseLectureAt: null,
    accuseLecturePar: null,
    // §retour Betty du 23/09/2026 ("Documents, avec une diffusion") : identifiant commun à toutes
    // les copies d'un même document déposé pour tout un périmètre (voir DB.diffuserDocument) — reste
    // `null` pour un document individuel classique, jamais réutilisé pour autre chose (ex. deux
    // documents SANS RAPPORT qui porteraient le même nom pour deux salariés différents restent
    // distincts, diffusionId n'est JAMAIS déduit du nom/catégorie).
    diffusionId: null,
    dateCreation: null,
    dateModification: null
  };
}

/** Ticket support envoyé à BERTOLIS (Phase 2 sprint amélioration RH, §16-17) — voir
 * supabase/migrations/0017_support_tickets.sql. Les commentaires ne se manipulent JAMAIS en lisant
 * puis réécrivant ce tableau directement (risque de perte de message si salarié et BERTOLIS
 * répondent presque en même temps) : toujours passer par DB.addTicketComment(), qui appelle la
 * fonction SQL atomique append_ticket_comment(). */
function makeEmptyTicket() {
  return {
    id: null,
    employeeId: null,
    route: '',
    contexte: {}, // vue courante + éventuel identifiant déjà en state au moment de la création
    titre: '',
    description: '',
    categorie: '',
    priorite: 'normale', // 'basse' | 'normale' | 'haute'
    statut: 'ouvert', // 'ouvert' | 'en_cours' | 'resolu' | 'livre' | 'ferme'
    pieceJointe: null, // { nom, dataUrl } | null
    comments: [], // [{ auteur, texte, date }]
    historique: [], // [{ date, action, auteur }], un changement de statut par entrée
    dateLivraison: null, // renseignée automatiquement quand statut passe à 'livre'
    aiAnalysis: null, // { categorieSuggeree, prioriteSuggeree, resume, pointsCles } | null, suggestion IA, jamais appliquée automatiquement
    dateCreation: null,
    dateModification: null
  };
}

/** Libellé d'une note de frais : obligatoire ET significatif (brief du 12/10/2026, A3) — 3 caractères
 * minimum après nettoyage, au moins une lettre (jamais « 123 » ou « ... »). Retourne le libellé
 * nettoyé (espaces multiples fusionnés) à enregistrer. */
const LIBELLE_NOTE_FRAIS_MIN = 3;
function validerLibelleNoteFrais(libelle) {
  const propre = String(libelle == null ? '' : libelle).replace(/\s+/g, ' ').trim();
  if (propre.length < LIBELLE_NOTE_FRAIS_MIN) {
    return { ok: false, error: 'Le libellé doit faire au moins ' + LIBELLE_NOTE_FRAIS_MIN + ' caractères (ex. « Taxi gare »).' };
  }
  if (!/\p{L}/u.test(propre)) {
    return { ok: false, error: 'Le libellé doit contenir des lettres : décrivez la dépense (ex. « Déjeuner client »).' };
  }
  return { ok: true, libelle: propre };
}

function computeMontantHT(montantTTC, tauxTVA) {
  return round2(montantTTC / (1 + (Number(tauxTVA) || 0) / 100));
}

function computeMontantTVA(montantTTC, tauxTVA) {
  return round2(montantTTC - computeMontantHT(montantTTC, tauxTVA));
}

/** Ventilation TTC / HT / TVA d'une note, affichée en direct dans le formulaire (brief du 12/10/2026, C1). `texte` est
 * vide tant que le montant saisi n'est pas un nombre. La TVA se déduit du HT arrondi : HT + TVA = TTC au centime. */
function ventilationTvaNote(montantTTC, tauxTVA) {
  const ttc = typeof montantTTC === 'string' ? Number(montantTTC.replace(',', '.')) : Number(montantTTC);
  if (montantTTC === '' || montantTTC == null || !Number.isFinite(ttc)) return { ttc: null, ht: null, tva: null, texte: '' };
  const taux = Number(tauxTVA) || 0;
  const ht = computeMontantHT(ttc, taux);
  const tva = computeMontantTVA(ttc, taux);
  return { ttc: round2(ttc), ht, tva, texte: 'HT ' + formatCurrencyFR(ht) + ' · TVA ' + formatCurrencyFR(tva) + ' (' + formatPercentFR(taux) + ') · TTC ' + formatCurrencyFR(round2(ttc)) };
}

/**
 * Barème kilométrique officiel, par motorisation/tranche de puissance fiscale/distance annuelle.
 * §retour Betty du 11/09/2026 (point 5, "ce qui reste ouvert") : le commentaire précédent (07/09)
 * documentait honnêtement que ceci n'était PAS paramétrable — corrigé ici sur deux axes demandés
 * explicitement : la MOTORISATION (voiture/moto/cyclomoteur, des barèmes officiels de STRUCTURE
 * différente, pas seulement de valeurs — seuils de distance à 5000/20000 km pour une voiture contre
 * 3000/6000 km pour un deux-roues) et une majoration de 20 % pour les véhicules électriques (en
 * vigueur depuis le barème 2021, arrêté du 1er février 2022 — à vérifier que ce taux n'a pas changé
 * avant application en paie). Voir calculateIndemniteKilometrique(distanceKm, puissanceFiscale,
 * kmDejaDeclares, { typeVehicule, electrique, annee }) plus bas.
 *
 * ⚠️ VALEURS INDICATIVES, PAS ENCORE CONFIRMÉES PAR ANNÉE CIVILE DISTINCTE — même esprit que
 * CONVENTION_COLLECTIVE_RULES un peu plus haut dans ce fichier : la STRUCTURE (tranches par CV,
 * seuils de distance, majoration électrique) est correcte, mais les valeurs exactes moto/
 * cyclomoteur en particulier n'ont pas pu être vérifiées avec certitude au moment d'écrire ceci — à
 * confronter au barème officiel en vigueur (service-public.fr/impots.gouv.fr) avant toute
 * application réelle en paie. Une erreur ici a un impact financier direct pour le salarié.
 *
 * Un seul jeu de valeurs par motorisation pour l'instant (pas un historique complet année par
 * année) : ajouter une année future se fait en ajoutant une clé au tableau correspondant ci-dessous
 * — getBaremeKilometrique retombe sur l'année connue la plus proche si l'année demandée n'a pas
 * encore été saisie, plutôt que d'échouer.
 */
const BAREMES_KILOMETRIQUES = {
  voiture: {
    2026: [
      { cvMax: 3, tranche1: 0.529, tranche2Coef: 0.316, tranche2Fixe: 1065, tranche3: 0.370 },
      { cvMax: 4, tranche1: 0.606, tranche2Coef: 0.340, tranche2Fixe: 1330, tranche3: 0.407 },
      { cvMax: 5, tranche1: 0.636, tranche2Coef: 0.357, tranche2Fixe: 1395, tranche3: 0.427 },
      { cvMax: 6, tranche1: 0.665, tranche2Coef: 0.374, tranche2Fixe: 1457, tranche3: 0.447 },
      { cvMax: Infinity, tranche1: 0.697, tranche2Coef: 0.394, tranche2Fixe: 1515, tranche3: 0.470 }
    ]
  },
  // Seuils 3000/6000 km (voir getSeuilsKilometriques) — structure officielle à 3 tranches de
  // puissance (1-2 CV / 3-5 CV / plus de 5 CV), valeurs ⚠️ à vérifier avant application réelle.
  moto: {
    2026: [
      { cvMax: 2, tranche1: 0.395, tranche2Coef: 0.099, tranche2Fixe: 891, tranche3: 0.248 }, // 0,248 : continuité à 6 000 km (0,099 x 6000 + 891 = 1485 = 0,2475 x 6000), sinon l'indemnité devenait négative
      { cvMax: 5, tranche1: 0.468, tranche2Coef: 0.082, tranche2Fixe: 1158, tranche3: 0.275 }, // 0,275 : continuité à 6 000 km (0,082 x 6000 + 1158 = 1650 = 0,275 x 6000)
      { cvMax: Infinity, tranche1: 0.606, tranche2Coef: 0.079, tranche2Fixe: 1583, tranche3: 0.343 }
    ]
  },
  // Cyclomoteurs (< 50 cm3) : pas de tranche par puissance fiscale dans le barème officiel (un
  // deux-roues de cette catégorie n'a pas de CV au sens fiscal habituel) — un seul jeu de
  // coefficients, cvMax: Infinity pour que la même logique de recherche de tranche s'applique sans
  // cas particulier ailleurs dans le code.
  cyclomoteur: {
    2026: [
      { cvMax: Infinity, tranche1: 0.315, tranche2Coef: 0.079, tranche2Fixe: 711, tranche3: 0.198 }
    ]
  }
};

const MAJORATION_VEHICULE_ELECTRIQUE = 0.20;

/** Lignes du barème de l'ENTREPRISE applicables (année de la note ou dernière année antérieure renseignée, uniquement
 * si l'entreprise l'a confirmé) ; null si elle n'en a pas pour cette motorisation. cvMax null = « et plus ». */
function getBaremeEntrepriseKilometrique(typeVehicule, annee, settings) {
  const parAnnee = (settings && settings.baremesKilometriques) || {};
  const demandee = Number(annee) || new Date().getFullYear();
  const annees = Object.keys(parAnnee).map(Number)
    .filter(y => y <= demandee && parAnnee[y] && parAnnee[y].valide && Array.isArray(parAnnee[y][typeVehicule]) && parAnnee[y][typeVehicule].length)
    .sort((a, b) => a - b);
  if (!annees.length) return null;
  const annee0 = annees[annees.length - 1];
  return { annee: annee0, lignes: parAnnee[annee0][typeVehicule].map(l => ({ ...l, cvMax: l.cvMax == null ? Infinity : Number(l.cvMax) })) };
}

/** D'où vient le barème utilisé : « entreprise » (validé par elle) ou « indicatif » (valeurs de la plateforme, NON
 * validées, à vérifier avant tout usage en paie). */
function infoBaremeKilometrique(typeVehicule, annee, settings) {
  const entreprise = getBaremeEntrepriseKilometrique(typeVehicule, annee, settings);
  return entreprise ? { source: 'entreprise', annee: entreprise.annee, valide: true } : { source: 'indicatif', annee: null, valide: false };
}

/** Contrôle et normalise la saisie du barème (écran Paramètres) : nombres (virgule acceptée), jamais négatifs, puissances
 * fiscales strictement croissantes, dernière tranche « et plus » (cvMax null, car Infinity ne survit pas à
 * l'enregistrement JSON). */
function normaliserBaremeKilometriqueSaisi(saisie) {
  const nombre = (v) => {
    const t = String(v == null ? '' : v).replace(/\s/g, '').replace(',', '.');
    return t === '' ? NaN : Number(t);
  };
  const bareme = {};
  for (const type of ['voiture', 'moto', 'cyclomoteur']) {
    const lignes = saisie && saisie[type];
    if (!Array.isArray(lignes) || !lignes.length) continue;
    const resultat = [];
    let precedent = 0;
    for (let i = 0; i < lignes.length; i++) {
      const l = lignes[i];
      const derniere = i === lignes.length - 1;
      const champs = { tranche1: nombre(l.tranche1), tranche2Coef: nombre(l.tranche2Coef), tranche2Fixe: nombre(l.tranche2Fixe), tranche3: nombre(l.tranche3) };
      const invalide = Object.entries(champs).find(([, v]) => !Number.isFinite(v) || v < 0);
      if (invalide) return { ok: false, error: 'Barème ' + type + ', ligne ' + (i + 1) + ' : « ' + invalide[0] + ' » doit être un nombre positif.' };
      let cvMax = null;
      if (!derniere) {
        cvMax = nombre(l.cvMax);
        if (!Number.isFinite(cvMax) || cvMax <= precedent) return { ok: false, error: 'Barème ' + type + ', ligne ' + (i + 1) + ' : les puissances fiscales doivent être croissantes.' };
        precedent = cvMax;
      } else {
        const brut = nombre(l.cvMax);
        if (Number.isFinite(brut) && brut <= precedent) return { ok: false, error: 'Barème ' + type + ', ligne ' + (i + 1) + ' : les puissances fiscales doivent être croissantes.' };
        cvMax = null;
      }
      resultat.push({ cvMax, ...champs });
    }
    bareme[type] = resultat;
  }
  if (!Object.keys(bareme).length) return { ok: false, error: 'Aucun barème à enregistrer.' };
  return { ok: true, bareme };
}

function getBaremeKilometrique(typeVehicule, annee, settings) {
  const entreprise = getBaremeEntrepriseKilometrique(typeVehicule, annee, settings);
  if (entreprise) return entreprise.lignes;
  const tables = BAREMES_KILOMETRIQUES[typeVehicule] || BAREMES_KILOMETRIQUES.voiture;
  const years = Object.keys(tables).map(Number).sort((a, b) => a - b);
  const demandee = Number(annee) || years[years.length - 1];
  const applicable = years.filter(y => y <= demandee).pop() ?? years[0];
  return tables[applicable];
}

/** Seuils de distance annuelle qui délimitent les 3 tranches du barème — 5000/20000 km pour une
 * voiture, 3000/6000 km pour un deux-roues (moto ou cyclomoteur), structure officielle distincte. */
function getSeuilsKilometriques(typeVehicule) {
  return (typeVehicule === 'moto' || typeVehicule === 'cyclomoteur') ? { seuil1: 3000, seuil2: 6000 } : { seuil1: 5000, seuil2: 20000 };
}

/** §retour Betty du 07/09/2026 (point 1, le plus sérieux des défauts frais) : le barème fiscal
 * s'applique aux kilomètres parcourus DANS L'ANNÉE, pas trajet par trajet — trois notes de 2500 km
 * chacune (7500 km au total) ne doivent pas être 3 fois calculées comme "moins de 5000 km" (tranche 1
 * la plus avantageuse à tort), le total réel dépasse cette tranche dès la 3ᵉ. La fonction du barème
 * (bareme ci-dessous) renvoie déjà, par construction officielle, l'indemnité TOTALE due pour une
 * distance cumulée donnée (pas un taux marginal) — l'indemnité d'UNE note est donc la différence entre
 * le barème appliqué au cumul APRÈS cette note et le cumul AVANT (voir getKilometrageDejaDeclareAnnee).
 * Cette différence télescope correctement en somme sur l'année quel que soit l'ordre de saisie des
 * notes (bareme(k1) + [bareme(k1+k2)-bareme(k1)] + ... = bareme(total)) — aucune note déjà
 * enregistrée n'a donc besoin d'être réécrite rétroactivement quand une nouvelle fait franchir une
 * tranche, contrairement à un barème appliqué naïvement note par note. */
/** `options.typeVehicule` ('voiture' par défaut, ou 'moto'/'cyclomoteur'), `options.electrique`
 * (majoration de 20 %, voir MAJORATION_VEHICULE_ELECTRIQUE) et `options.annee` (barème applicable,
 * voir getBaremeKilometrique) — tous optionnels, un appel sans options reproduit exactement le
 * comportement d'avant leur ajout (barème voiture, sans majoration, dernière année connue). La
 * majoration s'applique à l'indemnité MARGINALE déjà calculée ci-dessous (mathématiquement
 * équivalent à l'appliquer à bareme() avant la différence, car un pourcentage constant se
 * télescope de la même façon : 1,2×(a−b) = 1,2a − 1,2b), plus simple à écrire ainsi. */
function calculateIndemniteKilometrique(distanceKm, puissanceFiscale, kmDejaDeclares, options = {}) {
  const typeVehicule = options.typeVehicule || 'voiture';
  const tiers = getBaremeKilometrique(typeVehicule, options.annee, options.settings);
  const seuils = getSeuilsKilometriques(typeVehicule);
  const tier = tiers.find(b => puissanceFiscale <= b.cvMax) || tiers[tiers.length - 1];
  const bareme = (d) => {
    if (d <= 0) return 0;
    if (d <= seuils.seuil1) return d * tier.tranche1;
    if (d <= seuils.seuil2) return d * tier.tranche2Coef + tier.tranche2Fixe;
    return d * tier.tranche3;
  };
  const avant = Math.max(0, Number(kmDejaDeclares) || 0);
  const apres = avant + (Number(distanceKm) || 0);
  const montant = round2(bareme(apres) - bareme(avant));
  return options.electrique ? round2(montant * (1 + MAJORATION_VEHICULE_ELECTRIQUE)) : montant;
}

/** Kilomètres déjà déclarés par ce salarié sur l'année civile de `dateStr` (hors notes refusées/
 * annulées, qui n'ont jamais réellement consommé de tranche) — sert de point de départ au calcul
 * cumulatif ci-dessus. `excludeExpenseId` exclut la note elle-même si on recalcule une note déjà
 * enregistrée (jamais le cas aujourd'hui à la création, utile si une modification est ajoutée plus tard).
 * `typeVehicule` ('voiture' par défaut, compatible avec toute note saisie avant ce champ) : le cumul
 * doit être suivi SÉPARÉMENT par motorisation — voiture et moto ont des barèmes/tranches totalement
 * distincts, mélanger leurs kilomètres ferait basculer l'un dans une tranche à cause de l'autre. */
function getKilometrageDejaDeclareAnnee(employeeId, dateStr, allExpenses, excludeExpenseId, typeVehicule) {
  const year = (dateStr || '').slice(0, 4);
  if (!year) return 0;
  const type = typeVehicule || 'voiture';
  return allExpenses
    .filter(e => e.employeeId === employeeId && e.categorie === 'Kilométrique' && e.id !== excludeExpenseId
      && (e.date || '').slice(0, 4) === year && e.statut !== 'Refusé' && e.statut !== 'Annulé'
      && ((e.kilometrage && e.kilometrage.typeVehicule) || 'voiture') === type)
    .reduce((sum, e) => sum + ((e.kilometrage && Number(e.kilometrage.distanceKm)) || 0), 0);
}

/** §retour Betty du 07/09/2026 (revenu le 11/09/2026, "un vrai défaut de paiement") : refuser ou
 * annuler une note Kilométrique ne retire son kilométrage du cumul annuel que pour les FUTURES
 * notes (getKilometrageDejaDeclareAnnee exclut déjà Refusé/Annulé) — les notes DÉJÀ enregistrées
 * avant ce refus restent figées sur l'indemnité calculée à l'époque, sur un cumul qui n'existe plus
 * : le salarié perd la différence (jusqu'à un palier entier du barème, largement plusieurs centaines
 * d'euros à 5 CV). Rejoue donc le calcul cumulatif dans l'ordre de SAISIE d'origine (dateCreation,
 * jamais la date du trajet : c'est cet ordre-là qui a produit le montant initial de chaque note, pas
 * l'ordre chronologique des trajets) sur les seules notes encore valides de CETTE année pour CE
 * salarié. Pure fonction (pas d'écriture) — voir DB.recalculerIndemnitesKilometriques pour la
 * persistance, appelée après tout refus/annulation d'une note Kilométrique (voir
 * handleRefuseExpense/handleCancelExpense/handleSelfCancelExpense, app.js). */
function recalculerIndemnitesKilometriquesAnnee(employeeId, year, allExpenses, settings) {
  const notes = allExpenses
    .filter(e => e.employeeId === employeeId && e.categorie === 'Kilométrique'
      && (e.date || '').slice(0, 4) === year && e.statut !== 'Refusé' && e.statut !== 'Annulé')
    .sort((a, b) => (a.dateCreation || '').localeCompare(b.dateCreation || ''));
  // §retour Betty du 11/09/2026 (barème paramétrable par motorisation) : voiture/moto/cyclomoteur
  // ont des tranches totalement distinctes — le cumul doit être rejoué SÉPARÉMENT par motorisation,
  // jamais mélangé (voir le même principe dans getKilometrageDejaDeclareAnnee ci-dessus).
  const cumulParType = {};
  const misesAJour = [];
  notes.forEach(note => {
    const distanceKm = (note.kilometrage && Number(note.kilometrage.distanceKm)) || 0;
    const puissanceFiscale = note.kilometrage && note.kilometrage.puissanceFiscale;
    const typeVehicule = (note.kilometrage && note.kilometrage.typeVehicule) || 'voiture';
    const electrique = Boolean(note.kilometrage && note.kilometrage.electrique);
    const cumul = cumulParType[typeVehicule] || 0;
    const nouveauMontant = calculateIndemniteKilometrique(distanceKm, puissanceFiscale, cumul, { typeVehicule, electrique, annee: year, settings });
    cumulParType[typeVehicule] = cumul + distanceKm;
    // Une note déjà payée (datePaiement) garde son montant : le recalcul (après un refus, ou un barème confirmé en cours d'année)
    // réécrivait sinon un montant déjà versé, sans aucun écart signalé. Ses kilomètres comptent toujours dans le cumul.
    if (note.datePaiement) return;
    if (Math.abs(nouveauMontant - note.montantTTC) > 0.001) misesAJour.push({ id: note.id, montantTTC: nouveauMontant });
  });
  return misesAJour;
}

// ---------------------------------------------------------------------------
// Tickets restaurant — calcul automatique mensuel
// ---------------------------------------------------------------------------

/**
 * Calcule le nombre de tickets restaurant dus à un salarié pour un mois donné, à partir
 * des seules données réelles : jours travaillés, congés validés, télétravail validé et
 * jours fériés. Aucune saisie manuelle — uniquement paramétrable via les réglages.
 */
/** Clé de mois utilisée par employee.ticketsAjustements (§ CORRIGER_TICKETS_RESTAURANT), ex. "2026-07". */
function ticketsMonthKey(year, month) {
  return `${year}-${String(month + 1).padStart(2, '0')}`;
}

/** §retour Betty du 22/09/2026 (défaut 1.1, "les tickets restaurant ne peuvent pas être commandés") :
 * la version précédente arrêtait la boucle au jour courant (`if (dateStr > today) continue`), ce qui
 * n'a jamais calculé qu'un compteur de jours déjà travaillés, jamais un nombre de titres à commander
 * — juste un jour par mois (le dernier) donnait le bon chiffre, et un mois entièrement futur (le cas
 * réel d'une commande passée d'avance) donnait systématiquement zéro pour tout le monde. Le calcul
 * porte désormais TOUJOURS sur le mois complet, quelle que soit la date du jour — le réglage
 * ticketsDistribution ne change jamais cette formule, seulement le mois par défaut à l'écran (voir
 * son propre commentaire, DEFAULT_SETTINGS ci-dessus).
 *
 * Détail retourné pour que le chiffre soit vérifiable (demande explicite) : joursOuvres (jours du
 * mois qui correspondent au motif travaillé du salarié, dans les bornes embauche/départ) moins
 * joursFeriesFermetures moins joursAbsences (congé validé, ou télétravail si non inclus) = theorique
 * — auquel s'ajoute la régularisation du mois précédent (voir ci-dessous) et l'éventuelle correction
 * manuelle, pour obtenir nbTickets. */
function calculateTicketsRestaurant(employee, year, month, leaveRequests, teleworkRequests, settings) {
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const dayLabels = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
  let joursOuvres = 0;
  let joursFeriesFermetures = 0;
  let joursAbsences = 0;

  // Filtré une seule fois par salarié plutôt que de rescanner tous les congés/télétravail de l'entreprise à chaque jour du mois
  // (mesuré : ~35 000 comparaisons/salarié/mois sur toute l'entreprise -> quelques-unes seulement sur les demandes de CE salarié).
  const employeeLeaves = leaveRequests.filter(r => r.employeeId === employee.id && r.statut === 'Validé');
  const employeeTelework = teleworkRequests.filter(r => r.employeeId === employee.id && r.statut === 'Validé');

  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(year, month, day);
    const dateStr = toISODate(date);

    if (employee.dateEmbauche && dateStr < employee.dateEmbauche) continue;
    if (employee.dateDepart && dateStr > employee.dateDepart) continue;
    if (!(employee.joursTravailles || []).includes(dayLabels[date.getDay()])) continue;
    joursOuvres += 1;

    if (!isJourTravaillePourSalarie(dateStr, employee, settings)) { joursFeriesFermetures += 1; continue; }

    // Une demi-journée (matin OU après-midi) ne prive pas du ticket restaurant du jour : jour isolé, mais aussi premier jour d'une période qui commence l'après-midi
    // ou dernier jour d'une période qui finit le matin (demande n° 22 du 20/11/2026). Seule une absence sur la journée entière compte comme "non travaillé" ici.
    const onLeave = employeeLeaves.some(r =>
      dateStr >= r.dateDebut && dateStr <= r.dateFin && !demiJourneeSansRetraitDeTicket(r, dateStr));
    if (onLeave) { joursAbsences += 1; continue; }

    const remote = employeeTelework.some(r => dateStr >= r.dateDebut && dateStr <= r.dateFin);
    // Exclu SEULEMENT si le réglage vaut explicitement faux : une valeur absente (entreprise ancienne, appel avec
    // des réglages partiels) ne retire jamais un ticket — défaut voulu du brief du 12/10/2026 (B2).
    if (remote && settings.ticketsInclureTeletravail === false) { joursAbsences += 1; continue; }
  }

  const theorique = joursOuvres - joursFeriesFermetures - joursAbsences;

  // §retour Betty du 22/09/2026 : "l'écart doit apparaître sur la ligne du mois suivant... et être
  // intégré au total commandé" — jusqu'ici, calculerEcartRegularisationTickets ne servait qu'à
  // proposer un bouton "Régulariser" sur la ligne du mois DÉJÀ commandé ; l'écart du mois précédent
  // est désormais replié automatiquement dans le calcul de CE mois, visible dans le détail, sans
  // action manuelle requise. Un seul mois en arrière (pas de chaîne remontée explicitement) : si M-1
  // a lui-même intégré la régularisation de M-2, cette valeur est déjà comprise dans son propre
  // nbTickets, donc dans l'écart recalculé ici — rien à répéter.
  // Demande n° 23 du 20/11/2026 : la régularisation n'est plus appliquée automatiquement. Elle est proposée au RH dans la colonne « Pointage » (voir calculerPointageTickets),
  // qui la valide telle quelle, la modifie ou la refuse. Seules les corrections validées (employee.ticketsRegularisations) s'ajoutent ici, au mois auquel le RH les a appliquées.
  const regularisationsValidees = regularisationsAppliqueesAuMois(employee, ticketsMonthKey(year, month));
  const regularisationTotal = regularisationsValidees.reduce((somme, r) => somme + r.delta, 0);

  // Correction manuelle (§ CORRIGER_TICKETS_RESTAURANT) : ex. jour férié local non reconnu par le
  // calcul standard, déplacement professionnel sans droit à ticket... Remplace, n'ajoute pas, une
  // éventuelle correction précédente pour ce même mois — voir DB.ajusterTicketsRestaurant().
  const ajustement = (employee.ticketsAjustements && employee.ticketsAjustements[ticketsMonthKey(year, month)]) || 0;
  const nbTickets = Math.max(0, theorique + regularisationTotal + ajustement);

  const montantTotal = round2(nbTickets * settings.ticketsValeurFaciale);
  const partEmployeur = round2(montantTotal * settings.ticketsPartEmployeurPct / 100);
  const partSalarie = round2(montantTotal - partEmployeur);
  return {
    nbTickets, montantTotal, partEmployeur, partSalarie, ajustement,
    joursOuvres, joursFeriesFermetures, joursAbsences, theorique, regularisationsValidees, regularisationTotal
  };
}

/** Corrections de tickets VALIDÉES par le RH et appliquées au mois `cleMois` : [{ source: 'AAAA-MM', delta }]. Les refus (delta 0) n'y figurent pas. */
function regularisationsAppliqueesAuMois(employee, cleMois) {
  return (employee.ticketsRegularisations || [])
    .filter(r => r.appliqueAuMois === cleMois && Number(r.delta) !== 0)
    .map(r => ({ source: r.source, delta: Number(r.delta), decision: r.decision, par: r.par || null, le: r.le || null }));
}

/** Part de l'écart d'un mois déjà examinée par le RH (validée, modifiée ou refusée) : l'écart restant à proposer en est déduit. */
function ecartDejaTraiteTickets(employee, cleSource) {
  return (employee.ticketsRegularisations || []).filter(r => r.source === cleSource).reduce((somme, r) => somme + (Number(r.ecartTraite) || 0), 0);
}

/** Jours d'absence COMPLETS d'un salarié sur un mois : ceux qui retirent un ticket restaurant (la demi-journée, isolée ou en début / fin de période, n'en retire jamais,
 * voir demiJourneeSansRetraitDeTicket). Chaque jour porte son libellé (type de congé, ou « Télétravail » si le réglage le retire) et la date de dépôt de la demande. */
function absencesCompletesDuMois(employee, year, month, leaveRequests, teleworkRequests, settings, leaveTypes) {
  const jours = [];
  const dayLabels = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
  const typesParId = new Map((leaveTypes || []).map(t => [t.id, t]));
  const conges = (leaveRequests || []).filter(r => r.employeeId === employee.id && r.statut === 'Validé');
  const teletravail = (teleworkRequests || []).filter(r => r.employeeId === employee.id && r.statut === 'Validé');
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  for (let day = 1; day <= daysInMonth; day++) {
    const date = new Date(year, month, day);
    const dateStr = toISODate(date);
    if (employee.dateEmbauche && dateStr < employee.dateEmbauche) continue;
    if (employee.dateDepart && dateStr > employee.dateDepart) continue;
    if (!(employee.joursTravailles || []).includes(dayLabels[date.getDay()])) continue;
    if (!isJourTravaillePourSalarie(dateStr, employee, settings)) continue;
    const conge = conges.find(r => dateStr >= r.dateDebut && dateStr <= r.dateFin && !demiJourneeSansRetraitDeTicket(r, dateStr));
    if (conge) {
      const type = typesParId.get(conge.typeId);
      jours.push({ date: dateStr, libelle: type ? type.nom : 'Congé', creeLe: conge.dateCreation || null, demandeId: conge.id });
      continue;
    }
    const distant = teletravail.find(r => dateStr >= r.dateDebut && dateStr <= r.dateFin);
    if (distant && settings.ticketsInclureTeletravail === false) jours.push({ date: dateStr, libelle: 'Télétravail', creeLe: distant.dateCreation || null, demandeId: distant.id });
  }
  return jours;
}

/** Demi-journées de congé (CP, RTT...) d'un salarié sur un mois, pour l'export du calendrier et le pointage : [{ date, libelle, moment: 'matin'|'apres-midi' }]. */
function demiJourneesDuMois(employee, year, month, leaveRequests, leaveTypes) {
  const typesParId = new Map((leaveTypes || []).map(t => [t.id, t]));
  const resultat = [];
  const debutMois = toISODate(new Date(year, month, 1));
  const finMois = toISODate(new Date(year, month + 1, 0));
  (leaveRequests || []).filter(r => r.employeeId === employee.id && r.statut === 'Validé' && r.dateFin >= debutMois && r.dateDebut <= finMois).forEach(r => {
    const type = typesParId.get(r.typeId);
    const candidats = r.dateDebut === r.dateFin ? [r.dateDebut] : [r.dateDebut, r.dateFin];
    candidats.forEach(dateStr => {
      if (dateStr < debutMois || dateStr > finMois) return;
      const moment = getHalfDayForDate(r, dateStr);
      if (moment) resultat.push({ date: dateStr, libelle: type ? type.nom : 'Congé', moment });
    });
  });
  return resultat.sort((a, b) => a.date.localeCompare(b.date));
}

/** Mois (clé AAAA-MM) auquel une correction validée est appliquée : le premier mois, à partir du mois affiché et après le mois corrigé, dont la commande n'est pas encore passée. */
function moisCibleRegularisationTickets(employee, year, moisAffiche, anneeSource, moisSource) {
  let cursor = new Date(year, moisAffiche, 1);
  const apresSource = new Date(anneeSource, moisSource + 1, 1);
  if (cursor < apresSource) cursor = apresSource;
  for (let i = 0; i < 24; i++) {
    const cle = ticketsMonthKey(cursor.getFullYear(), cursor.getMonth());
    if (!employee.ticketsCommandesEnregistrees || employee.ticketsCommandesEnregistrees[cle] == null) return cle;
    cursor = new Date(cursor.getFullYear(), cursor.getMonth() + 1, 1);
  }
  return ticketsMonthKey(cursor.getFullYear(), cursor.getMonth());
}

/**
 * Pointage des tickets restaurant d'un salarié, du 1er janvier de `year` jusqu'au mois affiché (demande n° 23 du 20/11/2026) :
 *  - cumul des jours d'absence complets (hors demi-journées) ;
 *  - tickets distribués en cumul (commandes enregistrées dans Nexus) face aux tickets dus d'après les absences connues aujourd'hui ;
 *  - propositions de correction par mois commandé, avec les jours qui constituent l'écart (date, type, date de dépôt) ; elles ne sont JAMAIS appliquées d'office.
 * Un mois sans commande enregistrée (commandé hors de Nexus) est signalé : le RH peut y saisir le nombre distribué pour le contrôler aussi.
 */
function calculerPointageTickets(employee, year, moisAffiche, leaveRequests, teleworkRequests, settings, leaveTypes) {
  const dates = (settings && settings.ticketsCommandesDates) || {};
  const instants = (settings && settings.ticketsCommandesInstants) || {};
  const pointage = { joursAbsence: 0, demiJournees: 0, distribues: 0, dus: 0, ecartCumul: 0, moisSansCommande: [], propositions: [] };
  for (let m = 0; m <= moisAffiche; m++) {
    const cle = ticketsMonthKey(year, m);
    const actuel = calculateTicketsRestaurant(employee, year, m, leaveRequests, teleworkRequests, settings);
    const absences = absencesCompletesDuMois(employee, year, m, leaveRequests, teleworkRequests, settings, leaveTypes);
    pointage.joursAbsence += absences.length;
    pointage.demiJournees += demiJourneesDuMois(employee, year, m, leaveRequests, leaveTypes).length * 1;
    const commande = employee.ticketsCommandesEnregistrees ? employee.ticketsCommandesEnregistrees[cle] : null;
    if (commande == null) { pointage.moisSansCommande.push({ cle, annee: year, mois: m }); continue; }
    pointage.distribues += commande;
    pointage.dus += actuel.nbTickets;
    const ecart = actuel.nbTickets - commande;
    const restant = ecart - ecartDejaTraiteTickets(employee, cle);
    if (restant === 0) continue;
    // Jours déposés APRÈS la commande de ce mois : ce sont eux qui expliquent un écart négatif. Date de commande inconnue (mois saisi à la main) : tous les jours du mois, à vérifier.
    const dateCommande = dates[cle] || null;
    const lignes = absences
      .filter(j => !dateCommande || (j.creeLe && (instants[cle] ? String(j.creeLe) > instants[cle] : String(j.creeLe).slice(0, 10) > dateCommande)))
      .map(j => ({ date: j.date, libelle: j.libelle, creeLe: j.creeLe ? String(j.creeLe).slice(0, 10) : null }));
    pointage.propositions.push({
      cle, annee: year, mois: m, commande, actuel: actuel.nbTickets, ecart, restant, lignes, dateCommande,
      incertain: !dateCommande,
      moisCible: moisCibleRegularisationTickets(employee, year, moisAffiche, year, m)
    });
  }
  pointage.ecartCumul = pointage.dus - pointage.distribues;
  return pointage;
}

/** §retour Betty du 14/09/2026 (Tickets restaurant point 3, "régularisation automatique du mois
 * précédent") : compare le nombre de titres tel que COMMANDÉ (snapshot au moment de la génération
 * du fichier de commande, voir DB.enregistrerCommandeTickets) au calcul ACTUEL — si une absence
 * déclarée après coup a changé le résultat, l'écart apparaît ici. Retourne null si rien n'a jamais
 * été commandé pour ce mois, ou si le calcul actuel correspond déjà (une correction manuelle a pu
 * déjà résorber l'écart entre-temps). */
function calculerEcartRegularisationTickets(employee, year, month, leaveRequests, teleworkRequests, settings) {
  const monthKey = ticketsMonthKey(year, month);
  const commande = employee.ticketsCommandesEnregistrees && employee.ticketsCommandesEnregistrees[monthKey];
  if (commande == null) return null;
  const actuel = calculateTicketsRestaurant(employee, year, month, leaveRequests, teleworkRequests, settings);
  const ecart = actuel.nbTickets - commande;
  if (ecart === 0) return null;
  return { commande, actuel: actuel.nbTickets, ecart };
}

/**
 * Moteur de workflow générique : une "chaîne de validation" est un simple tableau ordonné
 * de rôles (ex. ['manager','rh'], ['rh'], ['manager','proprietaire'], ou [] pour une validation
 * automatique). Utilisé identiquement par les congés, le télétravail et les notes de frais —
 * chaque entreprise choisit sa chaîne dans Paramètres (ou par type pour les congés), sans
 * qu'aucun rôle ni ordre ne soit codé en dur dans le moteur lui-même.
 */
function computeInitialWorkflowStatus(workflow) {
  return (workflow && workflow.length > 0) ? 'En attente' : null;
}

function computeInitialWorkflowStep(workflow) {
  return (workflow && workflow.length > 0) ? 0 : -1;
}

/** §correctif régression du 26/08/2026 (retour QA, point 1) — remplace l'ancienne version de
 * resolveWorkflowWithFallback, qui décidait "existe-t-il un validateur pour cette étape" à partir
 * de DB.getEmployees(), c'est-à-dire le CACHE LOCAL de l'auteur de la demande. Ce cache est
 * lui-même filtré par la policy employees_select (0002_rls_policies.sql) : un salarié n'y voit que
 * sa propre fiche, un manager que son équipe — RH et Propriétaire n'y apparaissent JAMAIS pour ces
 * deux rôles. Conséquence réelle : pour toute demande créée par un salarié ou un manager, la
 * chaîne de validation était vidée (aucun validateur "visible"), le repli sur RH puis Propriétaire
 * échouait pour la même raison, et computeInitialWorkflowStatus(workflow) || 'Validé' (ou même
 * 'Remboursé' pour les notes de frais) auto-validait la demande sans qu'aucun validateur ne soit
 * jamais informé.
 *
 * Cette question ne peut être répondue de façon fiable QUE côté serveur (0037_workflow_resolution_
 * serveur.sql, security definer, visibilité complète et indépendante de l'appelant). Si l'appel
 * échoue ou est indisponible (hors ligne, mode démo sans Supabase), on NE retombe JAMAIS sur un
 * circuit vide : on conserve le circuit d'ORIGINE tel que configuré sur le type, sans le réduire.
 * Une demande qui reste "En attente" à tort est un désagrément ; une demande auto-validée à tort
 * est une faute. */
/** §retour QA du 26/08/2026 (point 6.7) : `overrides` (optionnel — objet {stepIndex: [employeeId]},
 * voir leaveType.workflowValidatorOverrides) désigne des valideurs nommés qui REMPLACENT la
 * résolution par rôle pour l'étape concernée. Une étape avec un valideur nommé est TOUJOURS
 * conservée (jamais envoyée au serveur pour la question "existe-t-il quelqu'un ?" — la réponse est
 * déjà écrite, littéralement, par un RH/Propriétaire sur le type) ; seules les étapes SANS valideur
 * nommé passent par la résolution serveur habituelle, inchangée. Les positions nominatives sont
 * réinsérées à leur place d'origine après la réponse serveur, avec leur propre index recalculé
 * (`overrides` en retour) — nécessaire car une étape par rôle intercalée peut être retirée par le
 * serveur, ce qui décale les index des étapes nominatives suivantes. */
async function resolveWorkflowWithFallback(employeeId, rawWorkflow, domain, overrides) {
  const workflow = rawWorkflow || [];
  if (!workflow.length) return { workflow: [], overrides: {}, escalated: false };
  const ov = overrides || {};
  const isOverridden = (i) => Array.isArray(ov[String(i)]) && ov[String(i)].length > 0;

  if (workflow.every((_, i) => isOverridden(i))) return { workflow, overrides: ov, escalated: false };

  const roleBasedRoles = workflow.filter((_, i) => !isOverridden(i));
  try {
    const result = await window.SupabaseSync.resolveWorkflowWithFallback(employeeId, roleBasedRoles, domain);
    if (!result.success) throw new Error(result.error || 'Réponse serveur invalide.');
    const serverKept = result.workflow || [];
    let serverIdx = 0;
    const merged = [];
    const mergedOverrides = {};
    workflow.forEach((role, i) => {
      if (isOverridden(i)) { mergedOverrides[String(merged.length)] = ov[String(i)]; merged.push(role); return; }
      if (serverIdx < serverKept.length && serverKept[serverIdx] === role) { merged.push(role); serverIdx++; }
      // sinon : étape retirée par le serveur (aucun valideur par rôle pour celle-ci), ignorée.
    });
    // Ce qui reste dans serverKept au-delà de serverIdx est l'ajout d'escalade du serveur (rh/
    // proprietaire, jamais dans roleBasedRoles) — pertinent seulement si aucune étape nominative n'a
    // déjà sauvé la chaîne (sinon la chaîne n'est pas réellement "vide", pas besoin d'escalader).
    if (merged.length === 0 && serverIdx < serverKept.length) merged.push(...serverKept.slice(serverIdx));
    return { workflow: merged, overrides: mergedOverrides, escalated: JSON.stringify(merged) !== JSON.stringify(workflow) };
  } catch (err) {
    console.error('resolveWorkflowWithFallback : résolution serveur indisponible, conservation du circuit d\'origine.', err);
    return { workflow, overrides: ov, escalated: false };
  }
}

/** Même correctif que resolveWorkflowWithFallback ci-dessus, pour le ciblage des emails de
 * notification (§7.4) plutôt que pour le calcul du circuit lui-même — resolve_validator_employee_
 * ids_for_step (0037) tourne côté serveur avec une visibilité complète. Si l'appel échoue, on ne
 * notifie personne plutôt que de deviner : mieux vaut une notification manquante (visible dans le
 * "Centre d'action" du validateur de toute façon) qu'une notification envoyée au hasard. */
/** §retour QA du 26/08/2026 (point 6.7) : `overrideIds`, si présent et non vide, désigne les
 * valideurs nommés de cette étape (voir request.workflowValidatorOverrides) — renvoyé directement,
 * sans appel serveur : c'est une liste déjà choisie par un RH/Propriétaire, jamais une énumération
 * d'employés à calculer, donc aucun des risques qui imposaient de déplacer §1 côté serveur. */
async function resolveValidatorEmployeeIdsForStep(employeeId, role, overrideIds) {
  if (Array.isArray(overrideIds) && overrideIds.length > 0) return overrideIds;
  try {
    const result = await window.SupabaseSync.resolveValidatorEmployeeIdsForStep(employeeId, role);
    if (!result.success) throw new Error(result.error || 'Réponse serveur invalide.');
    return result.ids;
  } catch (err) {
    console.error('resolveValidatorEmployeeIdsForStep : résolution serveur indisponible.', err);
    return [];
  }
}

/** §correctif retour QA du 27/08/2026 (bug matricules dupliqués) : contrairement à
 * resolveWorkflowWithFallback/resolveValidatorEmployeeIdsForStep ci-dessus, qui se replient TOUJOURS
 * sur un comportement dégradé plutôt que de bloquer l'utilisateur, l'attribution du matricule NE PEUT
 * PAS se replier sur un calcul local — c'est précisément l'ancien calcul local (company.matriculeSeq,
 * jamais persisté par saveEmployees) qui produisait des doublons à chaque nouvelle session, un
 * salarié sur deux sessions/appareils différents pouvant recevoir le même numéro. Le numéro doit venir
 * du compteur atomique serveur (assign_matricule_number, 0040_matricule_atomique.sql) — sinon la
 * création du salarié échoue avec un message clair (voir addEmployee, et submitEmployeeForm/
 * importEmployeesRows côté app.js qui affichent l'erreur) plutôt que de risquer un doublon silencieux.
 */
async function assignMatricule(companyId, hireDateISO) {
  const year = (hireDateISO && /^\d{4}/.test(hireDateISO)) ? parseInt(hireDateISO.slice(0, 4), 10) : new Date().getFullYear();
  const result = await window.SupabaseSync.assignMatriculeNumber(companyId, year);
  if (!result.success) throw new Error(result.error || 'Impossible d\'attribuer un matricule : connexion au serveur requise. Réessayez.');
  return formatMatricule(year, result.number);
}

// Format AAAA-NNNN (année sur 4 chiffres, jamais 2 : une PME peut avoir des salariés embauchés avant
// 2000, une ambiguïté qu'un format sur 2 chiffres réintroduirait pour rien). Le séparateur reste
// configurable (settings.matriculeAvecTiret) — la numérotation/l'unicité, garanties côté serveur, ne
// dépendent jamais de ce choix purement cosmétique.
function formatMatricule(year, seq) {
  const num = String(seq).padStart(4, '0');
  const settings = DB.getSettings();
  return (settings && settings.matriculeAvecTiret === false) ? `${year}${num}` : `${year}-${num}`;
}

/** §retour Betty du 17/09/2026 (point 3, "les matricules sont mélangés") : réattribue TOUS les
 * matricules de l'entreprise courante par ordre chronologique d'embauche, via renumber_company_
 * matricules (0058_renumerotation_matricules.sql, réservée à RH/Propriétaire côté serveur — la
 * vérification de rôle CÔTÉ ÉCRAN dans openRenumeroterMatriculesModal, app.js, n'est qu'un confort
 * d'affichage, jamais la seule protection). Le serveur écrit déjà le nouveau matricule ET la ligne
 * d'audit correspondante avant même de répondre ici : n'applique le mapping obtenu QUE localement,
 * pour que l'écran reflète immédiatement le résultat sans le recalculer (et sans dupliquer l'audit).
 * Pas de repli local en cas d'échec réseau — un abandon en cours de renumérotation est décrit comme
 * sans risque au client (voir l'avertissement d'openRenumeroterMatriculesModal) : soit tout est
 * renuméroté côté serveur, soit rien (aucune ligne n'est modifiée avant l'appel RPC). */
async function renumberMatricules() {
  const company = DB.getCurrentCompany();
  const settings = DB.getSettings();
  const avecTiret = settings.matriculeAvecTiret !== false;
  const result = await window.SupabaseSync.renumberCompanyMatricules(company.id, avecTiret);
  if (!result.success) throw new Error(result.error || 'La renumérotation a échoué côté serveur. Aucun matricule n\'a été modifié.');

  const list = DB.getEmployees();
  const byId = new Map(list.map(e => [e.id, e]));
  let changed = 0;
  result.mappings.forEach(({ employeeId, ancien, nouveau }) => {
    const employee = byId.get(employeeId);
    if (employee && employee.matricule !== nouveau) {
      employee.matricule = nouveau;
      changed += 1;
    }
  });
  if (changed) DB.saveEmployees(list);
  return { count: result.mappings.length, changed };
}

/** §correctif audit du 23/08/2026 (§7.4) : notifie par email les validateurs de la PREMIÈRE étape
 * d'une demande qui vient d'être créée — factorisé ici, appelé depuis addLeaveRequest/
 * addTeleworkRequest/addExpense, plutôt que de tripler la même logique. Fire-and-forget comme
 * notifySlack juste au-dessus de chaque appelant : un échec email ne doit jamais remonter à
 * l'auteur de la demande, déjà bien créée à ce stade — d'où le .catch() silencieux malgré l'await.
 *
 * §correctif retour QA du 26/08/2026 (point 5.2) : ne résout plus les destinataires ici — la
 * fonction Edge notify-request-email relit désormais la VRAIE demande (requestId + domain) et en
 * dérive elle-même destinataires et contenu, jamais fait confiance à ce que le client fournirait. */
async function notifyValidatorsByEmailForNewRequest(requestId, domain) {
  try {
    await window.SupabaseSync.notifyRequestEmail(requestId, domain, 'a_valider');
  } catch (err) {
    // volontairement silencieux, voir commentaire ci-dessus.
  }
}

/** Fait avancer une demande d'une étape ; `finalStatut` est le statut de fin de circuit propre au module. */
/** §correctif QA du 26/08/2026 : `roleActuel` doit décrire qui a RÉELLEMENT validé, pas le rôle
 * SCHEDULED pour cette étape — un RH/Propriétaire peut valider en bypass (canActOnRequestFor,
 * app.js) sans que ce soit son tour dans le workflow, ce qui écrivait jusqu'ici "Validé par
 * Manager" alors que Manager n'avait jamais agi. `acteurRoleLabel` (le rôle de l'utilisateur
 * courant, fourni par l'appelant) prime donc sur le rôle programmé de l'étape ; à défaut, on
 * retombe sur l'ancien comportement (rôle programmé) pour ne pas casser un appel qui l'omettrait. */
function advanceWorkflow(request, finalStatut, acteurRoleLabel) {
  const historique = (request.historique || []).slice();
  const now = new Date().toISOString();
  const workflow = request.workflow || [];
  const nextIndex = request.etapeIndex + 1;
  const roleActuel = acteurRoleLabel || ROLE_LABELS[workflow[request.etapeIndex]] || workflow[request.etapeIndex];

  if (nextIndex < workflow.length) {
    const roleSuivant = ROLE_LABELS[workflow[nextIndex]] || workflow[nextIndex];
    historique.push({ date: now, action: `Validé par ${roleActuel}, en attente de ${roleSuivant}` });
    return { statut: 'En attente', etapeIndex: nextIndex, historique };
  }

  // §11 : le sprint liste explicitement "Validation manager" PUIS "Validation RH" comme étapes
  // distinctes de la timeline — l'étape finale doit donc nommer le rôle qui l'a validée, pas
  // seulement le statut générique ("Validé"/"Remboursé"), sinon on ne distingue plus qui a fait
  // cette dernière validation dans l'historique.
  historique.push({ date: now, action: roleActuel ? `${finalStatut} (par ${roleActuel})` : finalStatut });
  return { statut: finalStatut, etapeIndex: -1, historique };
}

/** §retour Betty du 07/09/2026 (point 2, l'autre défaut qui touche l'argent) : une note de frais
 * rattachée au mois de sa DATE DE DÉPENSE (plutôt qu'au mois où elle devient réellement payable,
 * c'est-à-dire validée) disparaît de la paie si elle a été validée après la clôture de son propre
 * mois — exactement le même défaut déjà corrigé côté congés à cheval sur deux mois. Le mois de paie
 * d'une note "Remboursé" doit donc être celui où advanceWorkflow l'a fait basculer à ce statut
 * (dernière entrée d'historique commençant par "Remboursé"), jamais celui de la dépense elle-même.
 * Repli sur dateCreation pour une note auto-validée à la création (workflow vide, voir addExpense) —
 * aucune entrée "Remboursé" n'existe alors dans historique, mais elle est bien payable dès sa création. */
/** §retour Betty du 07/09/2026 (point 10) : même salarié + même date + même montant + même
 * catégorie, sans qu'un mot ne le signale — le module Congés vérifie bien le chevauchement de deux
 * demandes (hasConflictingLeaveRequest), rien d'équivalent n'existait ici. Un AVERTISSEMENT à la
 * saisie (jamais un blocage, voir submitExpenseForm) : deux frais identiques le même jour restent
 * légitimes dans de rares cas. Exclut les notes déjà refusées/annulées, qui ne comptent plus.
 */
function findDuplicateExpense(employeeId, categorie, dateStr, montantTTC, allExpenses, excludeExpenseId) {
  return allExpenses.find(e => e.id !== excludeExpenseId && e.employeeId === employeeId && e.categorie === categorie
    && e.date === dateStr && Math.abs(e.montantTTC - montantTTC) < 0.01
    && e.statut !== 'Refusé' && e.statut !== 'Annulé') || null;
}

/** Cycle de vie d'une note de frais (brief du 12/10/2026, A2). Les 4 statuts STOCKÉS ne changent pas : le
 * statut « Remboursé » signifie « validée » (dernière étape du circuit franchie) et la date de paiement
 * (datePaiement, posée par « Marquer comme payé ») est un second axe — d'où l'ancien affichage
 * contradictoire « Remboursé » + « à payer ». Libellés affichés : Soumise -> Validée, à payer ->
 * Remboursée, ou Refusée / Annulée. Un brouillon n'est pas une note : il vit dans les brouillons. */
const TRANSITIONS_NOTE_FRAIS = {
  'En attente': ['En attente', 'Remboursé', 'Refusé', 'Annulé'],
  'Remboursé': ['Remboursé', 'Annulé'],
  'Refusé': ['Refusé'],
  'Annulé': ['Annulé']
};

function transitionNoteFraisAutorisee(de, vers) {
  const permises = TRANSITIONS_NOTE_FRAIS[de];
  return Boolean(permises && permises.includes(vers));
}

function libelleStatutNoteFrais(expense) {
  switch (expense && expense.statut) {
    case 'En attente': return { libelle: 'Soumise', classe: 'warning' };
    case 'Remboursé': return expense.datePaiement
      ? { libelle: 'Remboursée', classe: 'success' }
      : { libelle: 'Validée, à payer', classe: 'info' };
    case 'Refusé': return { libelle: 'Refusée', classe: 'danger' };
    case 'Annulé': return { libelle: 'Annulée', classe: 'muted' };
    default: return { libelle: (expense && expense.statut) || '—', classe: 'muted' };
  }
}

/** Contrôle d'une demande de congé contre le solde (brief du 12/10/2026, B1). Ne concerne que les types de
 * congé à solde (ni illimités, ni absences). Retourne { ok, message }. `refDate` : date de début de la demande
 * (solde et acquisition évalués à cette date). */
function verifierSoldeDemandeConge(employee, leaveType, nbJours, allRequests, allLeaveTypes, settings, refDate) {
  if (!leaveType || leaveType.categorie !== 'conge' || leaveType.illimite || leaveType.acquisition === 'Illimitée') return { ok: true };
  const mode = (settings && settings.congesAnticipation) || 'sans_controle';
  if (mode !== 'interdit' && mode !== 'autorise_acquis_a_date') return { ok: true };
  const bilan = getLeaveBalance(employee, leaveType, allRequests, allLeaveTypes, refDate);
  if (bilan.disponible === Infinity) return { ok: true };
  const anticipation = mode === 'autorise_acquis_a_date';
  const enCours = anticipation && bilan.enCoursAcquisition ? bilan.enCoursAcquisition.acquis : 0;
  const plafond = round2(bilan.disponible + enCours);
  if (nbJours <= plafond + 0.001) return { ok: true, plafond };
  const detail = anticipation
    ? 'Les jours pris par anticipation sont limités aux jours déjà acquis à cette date.'
    : 'Les jours en cours d\'acquisition ne peuvent pas être pris avant leur acquisition (réglage Paramètres > Congés et absences).';
  return {
    ok: false, plafond,
    message: 'Solde insuffisant pour « ' + leaveType.nom + ' » : ' + formatDurationFR(nbJours) + ' demandés, ' + formatDurationFR(Math.max(0, plafond)) + ' disponibles. ' + detail
  };
}

/** Texte de l'écran des compteurs, selon le réglage d'anticipation. */
function libelleRegleAnticipationConges(settings) {
  const mode = (settings && settings.congesAnticipation) || 'sans_controle';
  if (mode === 'autorise_acquis_a_date') return 'ce qui s\'acquiert sur la période en cours peut être pris par anticipation, dans la limite des jours déjà acquis à date (réglage de l\'entreprise).';
  if (mode === 'interdit') return 'ce qui s\'acquiert sur la période en cours n\'est pas consommable avant sa propre clôture (la prise par anticipation est interdite dans les réglages).';
  return 'ce qui s\'acquiert sur la période en cours n\'est pas compté dans le solde disponible ; aucun contrôle ne bloque une demande au-dessus du solde (réglable dans Paramètres > Congés et absences).';
}

function getExpenseRembourseDate(expense) {
  const entry = (expense.historique || []).slice().reverse().find(h => (h.action || '').startsWith('Remboursé'));
  return (entry && entry.date) || expense.dateCreation || expense.date || '';
}

function getExpensePayableMonthKey(expense) {
  const date = getExpenseRembourseDate(expense);
  // Une date-heure ISO est en UTC : une validation le 1er du mois à 00:30 heure de Paris tombait dans le mois précédent.
  // Lue en heure locale pour la clé de mois (revue du 13/10/2026).
  if (date.length > 10) {
    const local = new Date(date);
    if (!Number.isNaN(local.getTime())) return toISODate(local).slice(0, 7);
  }
  return date.slice(0, 7);
}

// ---------------------------------------------------------------------------
// Export vers Nexus Gestion (comptabilité TPE) — brief du 14/10/2026. FORMAT = CONTRAT PARTAGÉ (version 1) : ne pas
// modifier les clés, leur ordre ni leurs types sans accord avec Nexus Gestion. Voir docs/exemple-export-nexus-rh-v1.json.
// ---------------------------------------------------------------------------

function sirenLuhnValide(siren) {
  let somme = 0;
  for (let i = 0; i < siren.length; i++) {
    let chiffre = Number(siren[siren.length - 1 - i]);
    if (i % 2 === 1) { chiffre *= 2; if (chiffre > 9) chiffre -= 9; }
    somme += chiffre;
  }
  return somme % 10 === 0;
}

/** SIREN (9 premiers chiffres du SIRET) de l'entreprise, contrôlé avant tout export : absent, incomplet, factice (que
 * des zéros, valeur de démonstration) ou de clé de contrôle fausse → export bloqué avec un message qui dit où corriger. */
function validerSirenPourExport(siret) {
  const chiffres = String(siret == null ? '' : siret).replace(/\D/g, '');
  const aide = ' Renseignez-le dans Paramètres > Entreprise.';
  if (!chiffres.length) return { ok: false, error: "Le SIRET de l'entreprise n'est pas renseigné : l'export vers Nexus Gestion en a besoin pour identifier l'entreprise." + aide };
  if (chiffres.length < 9) return { ok: false, error: 'Le SIRET de l\'entreprise est incomplet (' + chiffres.length + ' chiffres saisis, 14 attendus ; le SIREN en compte 9).' + aide };
  const siren = chiffres.slice(0, 9);
  if (/^0+$/.test(siren)) return { ok: false, error: "Le SIRET de l'entreprise est une valeur factice (que des zéros) : saisissez le vrai SIRET." + aide };
  if (!sirenLuhnValide(siren)) return { ok: false, error: 'Le SIREN ' + siren + ' n\'est pas valide (clé de contrôle fausse) : vérifiez le SIRET saisi.' + aide };
  return { ok: true, siren };
}

/** Date AAAA-MM-JJ (heure locale) depuis une date ou une date-heure ISO ; null si absente. */
function dateExportISO(valeur) {
  if (!valeur) return null;
  const texte = String(valeur);
  if (texte.length <= 10) return texte;
  const locale = new Date(texte);
  return Number.isNaN(locale.getTime()) ? texte.slice(0, 10) : toISODate(locale);
}

// ---------------------------------------------------------------------------
// Journal de paie mensuel (pont Nexus Gestion, phase 2, décision du 14/10/2026). Nexus RH NE CALCULE PAS la paie : ces
// montants sont saisis ou importés depuis le logiciel de paie externe, puis servent uniquement au bloc « paie » de l'export.
// ---------------------------------------------------------------------------

/** Montant écrit « à la française » (« 1 234,56 », « 1.234,56 € », « 1234.56 », « -15,30 ») → nombre ; null si illisible. */
function parseMontantFR(valeur) {
  if (typeof valeur === 'number') return Number.isFinite(valeur) ? valeur : null;
  if (valeur == null) return null;
  let texte = String(valeur).replace(/[\s  €]/g, '');
  if (!texte) return null;
  let signe = 1;
  if (texte[0] === '-' || texte[0] === '−') { signe = -1; texte = texte.slice(1); }
  else if (texte[0] === '+') texte = texte.slice(1);
  if (!/^[\d.,]+$/.test(texte) || !/\d/.test(texte)) return null;
  const virgules = (texte.match(/,/g) || []).length;
  const points = (texte.match(/\./g) || []).length;
  let normalise;
  if (virgules && points) {
    const sepDecimal = texte.lastIndexOf(',') > texte.lastIndexOf('.') ? ',' : '.';
    const sepMilliers = sepDecimal === ',' ? '.' : ',';
    if ((texte.match(sepDecimal === ',' ? /,/g : /\./g) || []).length > 1) return null;
    normalise = texte.split(sepMilliers).join('').replace(sepDecimal, '.');
  } else if (virgules) {
    if (virgules > 1) return null;
    normalise = texte.replace(',', '.');
  } else if (points > 1) {
    normalise = texte.split('.').join('');
  } else if (points === 1 && /^[1-9]\d{0,2}\.\d{3}$/.test(texte)) {
    normalise = texte.replace('.', ''); // « 1.234 » : séparateur de milliers
  } else {
    normalise = texte;
  }
  if (!/^\d+(\.\d+)?$/.test(normalise)) return null;
  return signe * Number(normalise);
}

function normaliserEnteteJournalPaie(texte) {
  return String(texte == null ? '' : texte).normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

/** Devine, d'après l'en-tête de chaque colonne, laquelle contient quoi. Rien n'est attribué au hasard : une colonne
 *  non reconnue reste absente du résultat (à choisir à la main). Retourne { champ: indexDeColonne }. */
function devinerColonnesJournalPaie(entetes) {
  const regles = [
    ['prelevement_source', /prelevement.*source|impot.*(source|revenu)|^pas$|\bpas\b.*(retenu|source)/],
    ['charges_patronales', /(cotis|charge).*(patron|employeur)|part patron|patronal/],
    ['charges_salariales', /(cotis|charge).*(salari|employ(?!eur)|ouvrier)|part salari|salarial/],
    ['net_a_payer', /net.*(payer|verser|paye)|a payer|a verser/],
    ['montant_organisme', /montant.*(organisme|caisse)|(organisme|caisse).*montant/],
    ['organisme', /organisme|caisse/],
    ['brut', /brut/]
  ];
  const resultat = {};
  const pris = new Set();
  const lus = (entetes || []).map(normaliserEnteteJournalPaie);
  regles.forEach(([champ, regle]) => {
    const i = lus.findIndex((texte, idx) => !pris.has(idx) && texte && regle.test(texte) && (champ !== 'brut' || !/cotis|charge/.test(texte)));
    if (i >= 0) { resultat[champ] = i; pris.add(i); }
  });
  return resultat;
}

/** Additionne les lignes d'un journal de paie importé (une ligne par salarié ou par organisme). Les lignes « Total » du
 *  fichier sont ignorées pour ne pas compter deux fois. Colonne non associée = 0, à compléter à la main. */
function agregerJournalPaie(lignes, colonnes) {
  const somme = { brut: 0, charges_salariales: 0, charges_patronales: 0, prelevement_source: 0, net_a_payer: 0 };
  const organismes = new Map();
  let lignesLues = 0;
  const lire = (ligne, champ) => (colonnes && Number.isInteger(colonnes[champ])) ? parseMontantFR(ligne[colonnes[champ]]) : null;
  (lignes || []).forEach(ligne => {
    if (!Array.isArray(ligne)) return;
    if (ligne.some(cellule => typeof cellule === 'string' && /^(sous[\s-]*)?total/.test(normaliserEnteteJournalPaie(cellule)))) return;
    let utile = false;
    Object.keys(somme).forEach(champ => {
      const valeur = lire(ligne, champ);
      if (valeur !== null) { somme[champ] += valeur; utile = true; }
    });
    const nomOrganisme = (colonnes && Number.isInteger(colonnes.organisme)) ? String(ligne[colonnes.organisme] == null ? '' : ligne[colonnes.organisme]).trim() : '';
    const montantOrganisme = lire(ligne, 'montant_organisme');
    if (nomOrganisme && montantOrganisme !== null) {
      organismes.set(nomOrganisme, (organismes.get(nomOrganisme) || 0) + montantOrganisme);
      utile = true;
    }
    if (utile) lignesLues++;
  });
  return {
    brut: round2(somme.brut),
    charges_salariales: round2(somme.charges_salariales),
    charges_patronales: round2(somme.charges_patronales),
    prelevement_source: round2(somme.prelevement_source),
    net_a_payer: round2(somme.net_a_payer),
    detail_par_organisme: Array.from(organismes, ([organisme, montant]) => ({ organisme, montant: round2(montant), prelevement_source: estOrganismePrelevementSource({ organisme }) })),
    lignesLues
  };
}

/** Montant en centimes entiers (comparaisons « au centime » : jamais de test d'égalité sur des décimaux). */
function centimesJournalPaie(n) { return Math.round(Number(n) * 100 + (n < 0 ? -1e-6 : 1e-6)); }

/** Un organisme est celui du prélèvement à la source quand la ligne est cochée comme telle ou quand son nom le dit. */
function estOrganismePrelevementSource(ligne) {
  if (!ligne) return false;
  if (typeof ligne.prelevement_source === 'boolean') return ligne.prelevement_source; // choix explicite de la personne
  return /pr[eé]l[eè]vement\s+(a|à)\s+la\s+source|imp[oô]t\s+sur\s+le\s+revenu|\bPAS\b|dgfip/i.test(String(ligne.organisme || ''));
}

/** Audit du 02/12/2026 : le journal saisi ou importé doit être cohérent AVANT d'être enregistré ou exporté. Cinq égalités, au centime :
 *   1. net avant impôt = brut − cotisations salariales (calculé, jamais saisi) ;
 *   2. net à payer = brut − cotisations salariales − prélèvement à la source ± autres éléments ;
 *   3. somme des organismes (hors prélèvement à la source) = cotisations salariales + cotisations patronales (les lignes d'organismes
 *      portent un seul montant dû : les contrôles « salarial » et « patronal » de la spécification v2 seront séparés avec l'export v2) ;
 *   4. somme des organismes du prélèvement à la source = prélèvement à la source.
 * Les contrôles 3 et 4 ne s'appliquent que si des organismes sont renseignés (liste facultative). Fonction pure, tolérante : un montant
 * illisible ou vide rend le contrôle « indéterminé » (ok: null), jamais faux. Retourne { ok, controles:[{ cle, libelle, attendu, obtenu, ok, message }], erreurs:[message] }. */
function controlerCoherenceJournalPaie(saisie) {
  const s = saisie || {};
  const lire = (v) => { const n = parseMontantFR(v); return n === null ? null : n; };
  const brut = lire(s.brut), sal = lire(s.charges_salariales), pat = lire(s.charges_patronales), net = lire(s.net_a_payer);
  const pasBrut = s.prelevement_source;
  const pas = (pasBrut === '' || pasBrut == null) ? 0 : lire(pasBrut);
  const euro = (n) => formatCurrencyFR(round2(n));
  const controles = [];
  const ajouter = (cle, libelle, attendu, obtenu, message) => {
    const determine = attendu !== null && obtenu !== null;
    const ok = determine ? centimesJournalPaie(attendu) === centimesJournalPaie(obtenu) : null;
    controles.push({ cle, libelle, attendu: determine ? round2(attendu) : null, obtenu: determine ? round2(obtenu) : null, ok, message: ok === false ? message(round2(attendu), round2(obtenu)) : '' });
  };

  // 2. Net à payer
  let autres = 0, autresLisibles = true;
  (s.autres_elements || []).forEach(l => {
    const vide = !l || l.montant === '' || l.montant == null;
    if (vide) return;
    const m = lire(l.montant);
    if (m === null) autresLisibles = false; else autres += m;
  });
  const netAvantImpot = (brut !== null && sal !== null) ? brut - sal : null;
  ajouter('net_avant_impot', 'Net avant impôt = brut − cotisations salariales', netAvantImpot, netAvantImpot, () => '');
  const netAttendu = (netAvantImpot !== null && pas !== null && autresLisibles) ? netAvantImpot - pas + autres : null;
  ajouter('net_a_payer', 'Net à payer = brut − cotisations salariales − prélèvement à la source ± autres éléments', netAttendu, net,
    (att, obt) => 'Le net à payer saisi (' + euro(obt) + ') ne correspond pas au calcul : brut ' + euro(brut) + ' − cotisations salariales ' + euro(sal) + ' − prélèvement à la source ' + euro(pas) + (autres ? ' ' + (autres < 0 ? '−' : '+') + ' autres éléments ' + euro(Math.abs(autres)) : '') + ' = ' + euro(att) + '.');

  // 3 et 4. Organismes
  const lignes = (s.detail_par_organisme || []).filter(l => l && (String(l.organisme || '').trim() || (l.montant !== '' && l.montant != null)));
  if (lignes.length) {
    let socialLisible = true, pasLisible = true, social = 0, prel = 0;
    lignes.forEach(l => {
      const m = lire(l.montant);
      if (estOrganismePrelevementSource(l)) { if (m === null) pasLisible = false; else prel += m; }
      else if (m === null) socialLisible = false; else social += m;
    });
    const cotisations = (sal !== null && pat !== null) ? sal + pat : null;
    ajouter('organismes_cotisations', 'Somme des organismes = cotisations salariales + patronales', cotisations, socialLisible ? social : null,
      (att, obt) => 'La somme des montants dus aux organismes (' + euro(obt) + ') ne correspond pas aux cotisations salariales et patronales (' + euro(att) + ').');
    ajouter('organismes_prelevement_source', 'Organisme du prélèvement à la source = prélèvement à la source', pas, pasLisible ? prel : null,
      (att, obt) => 'Le montant dû au titre du prélèvement à la source (' + euro(obt) + ' sur les lignes d\'organismes) ne correspond pas au prélèvement saisi (' + euro(att) + '). Cochez « Prélèvement à la source » sur la ligne concernée.');
  }
  const erreurs = controles.filter(c => c.ok === false).map(c => c.message);
  return { ok: erreurs.length === 0, controles, erreurs };
}

/** Contrôle et normalise la saisie d'un journal de paie : montants positifs ou nuls, date réelle, organismes complets, et cohérence des totaux (voir controlerCoherenceJournalPaie).
 *  Retourne { ok, journal } (clés dans l'ordre du contrat) ou { ok:false, error } en français. */
function validerJournalPaie(saisie) {
  const s = saisie || {};
  const champs = [['brut', 'Le brut'], ['charges_salariales', 'Les charges salariales'], ['charges_patronales', 'Les charges patronales'], ['net_a_payer', 'Le net à payer']];
  const journal = {};
  for (const [cle, libelle] of champs) {
    const brut = s[cle];
    if (brut === '' || brut == null) return { ok: false, error: libelle + " ne peut pas rester vide (mettez 0 s'il n'y en a pas)." };
    const valeur = parseMontantFR(brut);
    if (valeur === null) return { ok: false, error: libelle + " n'est pas un montant valide." };
    if (valeur < 0) return { ok: false, error: libelle + ' ne peut pas être négatif.' };
    journal[cle] = round2(valeur);
  }
  const date = String(s.date_paiement || '').trim();
  if (!date) return { ok: false, error: 'La date de paiement des salaires est obligatoire.' };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const reelle = m && (() => { const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])); return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]); })();
  if (!reelle) return { ok: false, error: "La date de paiement n'est pas une date valide." };
  journal.date_paiement = date;
  const detail = [];
  for (const ligne of (s.detail_par_organisme || [])) {
    const organisme = String((ligne && ligne.organisme) || '').trim();
    const montantBrut = ligne ? ligne.montant : '';
    const vide = montantBrut === '' || montantBrut == null;
    if (!organisme && vide) continue;
    if (!organisme) return { ok: false, error: "Un montant d'organisme n'a pas de nom d'organisme." };
    if (vide) return { ok: false, error: 'Indiquez le montant dû à ' + organisme + ' (ou supprimez la ligne).' };
    const montant = parseMontantFR(montantBrut);
    if (montant === null) return { ok: false, error: 'Le montant dû à ' + organisme + " n'est pas un montant valide." };
    if (montant < 0) return { ok: false, error: 'Le montant dû à ' + organisme + ' ne peut pas être négatif.' };
    const entree = { organisme, montant: round2(montant) };
    entree.prelevement_source = estOrganismePrelevementSource(ligne);
    detail.push(entree);
  }
  journal.detail_par_organisme = detail;
  // Prélèvement à la source (vide = 0) et autres éléments du net (primes nettes, acomptes, retenues… signés).
  const pasBrut = s.prelevement_source;
  const pas = (pasBrut === '' || pasBrut == null) ? 0 : parseMontantFR(pasBrut);
  if (pas === null) return { ok: false, error: "Le prélèvement à la source n'est pas un montant valide." };
  if (pas < 0) return { ok: false, error: 'Le prélèvement à la source ne peut pas être négatif.' };
  journal.prelevement_source = round2(pas);
  const autres = [];
  for (const ligne of (s.autres_elements || [])) {
    const libelle = String((ligne && ligne.libelle) || '').trim();
    const montantBrut = ligne ? ligne.montant : '';
    const vide = montantBrut === '' || montantBrut == null;
    if (!libelle && vide) continue;
    if (!libelle) return { ok: false, error: "Un montant « autre élément » n'a pas de libellé." };
    if (vide) return { ok: false, error: 'Indiquez le montant de « ' + libelle + ' » (ou supprimez la ligne).' };
    const montant = parseMontantFR(montantBrut);
    if (montant === null) return { ok: false, error: 'Le montant de « ' + libelle + " » n'est pas un montant valide." };
    autres.push({ libelle, montant: round2(montant) });
  }
  journal.autres_elements = autres;
  const coherence = controlerCoherenceJournalPaie(journal);
  if (!coherence.ok) return { ok: false, error: coherence.erreurs[0], erreurs: coherence.erreurs, controles: coherence.controles };
  return { ok: true, journal, controles: coherence.controles };
}

/** Construit l'export « nexus-rh-export » version 1 d'un mois. Pure : aucune lecture de la base, aucun appel réseau.
 *  - notes_de_frais : statut « Remboursé » (= validée, éventuellement payée) dont le mois de validation/remboursement est le
 *    mois exporté (même règle que la Préparation de paie) ; id = id de la note (stable) ; justificatif_url = CHEMIN de
 *    stockage ou null ; date_remboursement = date de paiement réel ou null ;
 *  - tickets_restaurant : nombre COMMANDÉ quand il a été enregistré, sinon recalculé ; null si le module est absent ;
 *  - paie : null tant qu'aucun journal de paie n'est enregistré pour le mois ; sinon le journal saisi ou importé (Nexus RH ne
 *    calcule pas la paie : montants issus du logiciel de paie externe). */
function construireExportNexusGestion({ annee, mois, maintenant, profile, lignesPaie, expenses, employees, settings, modules, journalPaie }) {
  const siren = validerSirenPourExport(profile && profile.siret);
  if (!siren.ok) return { ok: false, error: siren.error };
  let paie = null;
  if (journalPaie) {
    const controle = validerJournalPaie(journalPaie);
    if (!controle.ok) return { ok: false, error: 'Le journal de paie enregistré pour ce mois est incomplet : ' + controle.error + ' Corrigez-le dans Préparation de paie > Journal de paie.' };
    // Le format v1 n'a ni prélèvement à la source ni autres éléments : ils sont contrôlés à l'enregistrement et iront dans l'export v2.
    const { prelevement_source: _pas, autres_elements: _autres, ...contratV1 } = controle.journal;
    contratV1.detail_par_organisme = contratV1.detail_par_organisme.map(o => ({ organisme: o.organisme, montant: o.montant }));
    paie = contratV1;
  }
  const periode = annee + '-' + String(mois + 1).padStart(2, '0');
  const parId = new Map((employees || []).map(e => [e.id, e]));

  const notes = !(modules && modules.frais) ? [] : (expenses || [])
    .filter(n => n.statut === 'Remboursé' && getExpensePayableMonthKey(n) === periode)
    .map(n => {
      const salarie = parId.get(n.employeeId);
      const ttc = round2(Number(n.montantTTC) || 0);
      const taux = Number(n.tauxTVA) || 0;
      return {
        id: String(n.id),
        date: dateExportISO(n.date),
        salarie: salarie ? (salarie.prenom + ' ' + salarie.nom).trim() : 'Salarié inconnu',
        categorie: n.categorie,
        libelle: n.libelle,
        montant_ht: computeMontantHT(ttc, taux),
        tva: computeMontantTVA(ttc, taux),
        montant_ttc: ttc,
        taux_tva: taux,
        justificatif_url: (n.justificatif && typeof n.justificatif.path === 'string' && n.justificatif.path) ? n.justificatif.path : null,
        date_remboursement: dateExportISO(n.datePaiement)
      };
    })
    .sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));

  let tickets = null;
  if (modules && modules.tickets) {
    const nombre = (lignesPaie || []).reduce((somme, l) => {
      const commande = l.employee && l.employee.ticketsCommandesEnregistrees && l.employee.ticketsCommandesEnregistrees[periode];
      return somme + (typeof commande === 'number' ? commande : (l.tickets ? l.tickets.nbTickets : 0));
    }, 0);
    const montantTotal = round2(nombre * (Number(settings && settings.ticketsValeurFaciale) || 0));
    tickets = {
      nombre,
      montant_total: montantTotal,
      part_employeur: round2(montantTotal * (Number(settings && settings.ticketsPartEmployeurPct) || 0) / 100),
      date_commande: dateExportISO(((settings && settings.ticketsCommandesDates) || {})[periode])
    };
  }

  return {
    ok: true,
    export: {
      format: 'nexus-rh-export',
      version: 1,
      siren: siren.siren,
      periode,
      genere_le: (maintenant || new Date()).toISOString().replace(/\.\d{3}Z$/, 'Z'),
      notes_de_frais: notes,
      tickets_restaurant: tickets,
      paie
    }
  };
}

/** Refus/annulation génériques, communs aux congés et au télétravail (même forme de demande). */
/** §correctif audit du 23/08/2026 (§7.7) : un refus était jusqu'ici muet — le salarié voyait sa
 * demande refusée sans explication, et rien n'en gardait la trace. motif est désormais obligatoire
 * côté UI (openRefuseModal, app.js) ; stocké deux fois par commodité — motifRefus pour l'affichage
 * direct au salarié, et dans historique pour rester cohérent avec les autres actions déjà tracées là. */
function refuseRequest(request, motif, acteurRoleLabel) {
  const historique = (request.historique || []).slice();
  // Comme une validation (« Validé (par Manager) ») : l'historique nomme qui a refusé (retour du 19/11/2026). Sans rôle fourni, la mention reste « Refusé ».
  historique.push({ date: new Date().toISOString(), action: acteurRoleLabel ? `Refusé (par ${acteurRoleLabel})` : 'Refusé', motif });
  return { statut: 'Refusé', motifRefus: motif, historique };
}

function cancelRequest(request) {
  const historique = (request.historique || []).slice();
  historique.push({ date: new Date().toISOString(), action: 'Annulé' });
  return { statut: 'Annulé', historique };
}

/** §retour Betty du 07/09/2026 (point 7) : "Remboursé" n'est que la fin du CIRCUIT de validation
 * (advanceWorkflow) — rien n'enregistrait quand l'argent avait RÉELLEMENT été viré au salarié,
 * l'application affirmait donc un remboursement qui n'avait pas forcément eu lieu. datePaiement
 * reste distinct du statut/de la date de validation (voir getExpenseRembourseDate, utilisée pour
 * le rattachement au mois de paie — point 2 — qui reste sur la date de VALIDATION, pas de paiement :
 * ce sont deux besoins différents). Action manuelle explicite, jamais automatique. */
function markExpensePaid(expense) {
  const historique = (expense.historique || []).slice();
  const now = new Date().toISOString();
  historique.push({ date: now, action: 'Marqué comme payé' });
  return { datePaiement: now, historique };
}

/** Nombre de jours décomptés pour une période, selon les jours travaillés du salarié — ET les
 * jours fériés/fermetures (settings), via isJourTravaillePourSalarie (data.js:3145), déjà
 * construite pour les tickets restaurant : un jour férié ou une fermeture ne doit pas être
 * décompté comme un jour d'absence, exactement comme il n'aurait pas été travaillé de toute façon.
 *
 * §correctif audit du 23/08/2026 (§7.9) : `unite` ('ouvres' par défaut, comportement inchangé pour
 * tout appelant qui ne le précise pas) — le Code du travail exprime les congés payés en jours
 * OUVRABLES (tous les jours sauf le dimanche, une notion calendaire), alors que la plupart des
 * conventions comptent en jours OUVRÉS (le rythme RÉEL du salarié, employee.joursTravailles). Seul
 * un congé (leaveType.uniteDecompte) peut valoir 'ouvrables' — télétravail/notes de frais restent
 * toujours en jours ouvrés, cette distinction n'a de sens légal que pour les congés.
 *
 * §correctif audit du 23/08/2026 (§7.12) : `demiJourneeDebut`('apres-midi'|falsy) et
 * `demiJourneeFin` ('matin'|falsy) — permettent une demi-journée sur une période de PLUSIEURS
 * jours (ex. vendredi après-midi au mercredi matin), là où `demiJournee` seul n'agit que si
 * dateDebut === dateFin. Ignorés si la période est mono-jour (demiJournee ci-dessus s'applique
 * alors seul) — les deux mécanismes ne se cumulent jamais sur le même jour. */
/** §demande Betty du 10/09/2026 ("que ce soit affiché dans le planning équipe et calendrier
 * entreprise") : une demi-journée de congé se pose déjà (openLeaveRequestModal, `demiJournee` pour
 * un jour isolé ou `demiJourneeDebut`/`demiJourneeFin` pour le premier/dernier jour d'une période),
 * mais rien ne le signalait sur ces deux écrans — seul le nom du type de congé y apparaissait, comme
 * pour une journée complète. Renvoie 'matin'/'apres-midi' pour LA date précise concernée (jamais pour
 * un jour intermédiaire d'une période à cheval sur plusieurs jours, qui reste bien une journée
 * complète), ou null sinon — réutilisé à la fois par le Planning (par jour) et le Calendrier des
 * absences (sur les jours de début/fin d'un segment). */
function getHalfDayForDate(request, dateStr) {
  if (!request) return null;
  if (request.demiJournee && request.dateDebut === request.dateFin && dateStr === request.dateDebut) return request.demiJournee;
  if (request.demiJourneeDebut === 'apres-midi' && dateStr === request.dateDebut) return 'apres-midi';
  if (request.demiJourneeFin === 'matin' && dateStr === request.dateFin) return 'matin';
  return null;
}

/** Cette demande ne retire-t-elle PAS la journée `dateStr` du ticket restaurant ? (retour du 20/11/2026, demande n° 22) : une demi-journée de congé ou de RTT ne retire jamais de ticket,
 * qu'elle soit isolée (un seul jour) ou au début (après-midi) ou à la fin (matin) d'une période de plusieurs jours. */
function demiJourneeSansRetraitDeTicket(request, dateStr) {
  return Boolean(getHalfDayForDate(request, dateStr));
}

function computeWorkingDays(dateDebut, dateFin, demiJournee, employee, settings, unite = 'ouvres', demiJourneeDebut, demiJourneeFin) {
  if (!dateDebut || !dateFin) return 0;
  const start = parseISODateLocal(dateDebut);
  const end = parseISODateLocal(dateFin);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;

  const joursTravailles = employee && employee.joursTravailles;
  const workedDays = unite === 'ouvrables'
    ? ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam']
    : (joursTravailles && joursTravailles.length ? joursTravailles : ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven']);
  const dayLabels = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];

  let count = 0;
  const cursor = new Date(start);
  while (cursor <= end) {
    const dateStr = toISODate(cursor);
    if (workedDays.includes(dayLabels[cursor.getDay()]) && isJourTravaillePourSalarie(dateStr, employee, settings)) count += 1;
    cursor.setDate(cursor.getDate() + 1);
  }

  if (demiJournee && start.getTime() === end.getTime() && count === 1) {
    count = 0.5;
  } else if (start.getTime() !== end.getTime()) {
    // Ne retranche que si ce jour précis a effectivement été compté ci-dessus (jour travaillé, ni
    // férié ni fermeture) — sinon une demi-journée demandée un jour déjà non compté retrancherait
    // 0,5 en trop.
    const startCounted = workedDays.includes(dayLabels[start.getDay()]) && isJourTravaillePourSalarie(dateDebut, employee, settings);
    const endCounted = workedDays.includes(dayLabels[end.getDay()]) && isJourTravaillePourSalarie(dateFin, employee, settings);
    if (demiJourneeDebut === 'apres-midi' && startCounted) count -= 0.5;
    if (demiJourneeFin === 'matin' && endCounted) count -= 0.5;
  }
  return Math.max(0, count);
}

/**
 * Nombre de jours d'une demande (congé ou télétravail) qui tombent dans un mois donné,
 * en découpant la période aux bornes du mois. Réutilise computeWorkingDays plutôt que
 * de dupliquer la boucle de comptage — utilisé par l'export paie.
 */
function countRequestDaysInMonth(dateDebut, dateFin, demiJournee, year, month, employee, settings, unite = 'ouvres', demiJourneeDebut, demiJourneeFin) {
  const monthStart = new Date(year, month, 1);
  const monthEnd = new Date(year, month + 1, 0);
  const start = parseISODateLocal(dateDebut);
  const end = parseISODateLocal(dateFin);
  const clippedStart = start < monthStart ? monthStart : start;
  const clippedEnd = end > monthEnd ? monthEnd : end;
  if (clippedStart > clippedEnd) return 0;

  const fullyWithinMonth = start >= monthStart && end <= monthEnd;
  // Demi-journées de début/fin d'une période (ex. vendredi après-midi au lundi matin) : ne comptent que pour le mois qui contient
  // réellement ce premier ou ce dernier jour — sans elles, la paie comptait 1 jour plein par mois pour 0,5 + 0,5 (revue du 13/10/2026).
  const debutDansLeMois = start >= monthStart;
  const finDansLeMois = end <= monthEnd;
  return computeWorkingDays(toISODate(clippedStart), toISODate(clippedEnd), fullyWithinMonth && demiJournee, employee, settings, unite,
    debutDansLeMois ? demiJourneeDebut : undefined, finDansLeMois ? demiJourneeFin : undefined);
}

/**
 * Récapitulatif annuel d'un type de congé (retour du 21/10/2026 : « un récap CP/RTT par salarié et par année, pour pointer
 * facilement »). Pure : n'écrit rien.
 *  - mois[0..11] : jours VALIDÉS pris dans chaque mois de l'année (une demande à cheval sur deux mois est découpée) ;
 *  - enAttente : jours des demandes en attente de validation dans l'année (comptés à part, jamais mêlés aux jours pris) ;
 *  - solde : solde du type à la fin de l'année (au 31/12 pour une année passée, à la date du jour pour l'année en cours), ou null
 *    pour une année qui n'a pas commencé.
 * Refusées, annulées, autres années et autres types sont ignorés.
 */
function construireRecapAnnuelConges({ annee, employees, leaveType, requests, leaveTypes, settings, maintenant }) {
  const aujourdhui = maintenant || new Date();
  const anneeCourante = aujourdhui.getFullYear();
  const dateDeReference = annee < anneeCourante ? new Date(annee, 11, 31) : (annee === anneeCourante ? aujourdhui : null);
  const parSalarie = new Map();
  (requests || []).forEach(r => {
    if (r.typeId !== leaveType.id) return;
    if (!parSalarie.has(r.employeeId)) parSalarie.set(r.employeeId, []);
    parSalarie.get(r.employeeId).push(r);
  });

  const joursDuMois = (r, employee, mois) => countRequestDaysInMonth(r.dateDebut, r.dateFin, r.demiJournee, annee, mois, employee, settings, leaveType.uniteDecompte, r.demiJourneeDebut, r.demiJourneeFin);

  const lignes = (employees || []).map(employee => {
    const siennes = parSalarie.get(employee.id) || [];
    const mois = new Array(12).fill(0);
    let enAttente = 0;
    siennes.forEach(r => {
      if (r.statut !== 'Validé' && r.statut !== 'En attente') return;
      for (let m = 0; m < 12; m++) {
        const jours = joursDuMois(r, employee, m);
        if (!jours) continue;
        if (r.statut === 'Validé') mois[m] = round2(mois[m] + jours);
        else enAttente = round2(enAttente + jours);
      }
    });
    const totalPris = round2(mois.reduce((somme, j) => somme + j, 0));
    const solde = dateDeReference ? getLeaveBalance(employee, leaveType, siennes, leaveTypes, dateDeReference) : null;
    return { employee, mois, totalPris, enAttente, solde };
  });

  const totauxMois = new Array(12).fill(0).map((_, m) => round2(lignes.reduce((somme, l) => somme + l.mois[m], 0)));
  return { annee, type: leaveType, lignes, totauxMois, totalPris: round2(totauxMois.reduce((somme, j) => somme + j, 0)), totalEnAttente: round2(lignes.reduce((somme, l) => somme + l.enAttente, 0)) };
}

/** Revue du 09/12/2026, demande 9 : synthèse « par salarié et par année » de plusieurs types (typiquement congés payés et RTT) : une ligne par salarié et par année, avec pour
 * chaque type les jours acquis, pris dans l'année et le solde (au 31/12 d'une année passée, à ce jour pour l'année en cours, vide pour une année à venir). S'appuie sur
 * construireRecapAnnuelConges, donc les chiffres sont ceux du récapitulatif annuel et du Tableau des compteurs. */
function construireSyntheseAnnuelle({ annees, employees, types, requests, leaveTypes, settings, maintenant }) {
  const aujourdhui = maintenant || new Date();
  const parTypeEtAnnee = new Map();
  (annees || []).forEach(annee => {
    (types || []).forEach(type => {
      parTypeEtAnnee.set(type.id + '|' + annee, construireRecapAnnuelConges({ annee, employees, leaveType: type, requests, leaveTypes, settings, maintenant: aujourdhui }));
    });
  });
  const lignes = [];
  (employees || []).forEach((employee, index) => {
    (annees || []).forEach(annee => {
      const parType = (types || []).map(type => {
        const l = parTypeEtAnnee.get(type.id + '|' + annee).lignes[index];
        return {
          typeId: type.id,
          acquis: l.solde && l.solde.acquis !== Infinity ? l.solde.acquis : null,
          pris: l.totalPris,
          enAttente: l.enAttente,
          solde: l.solde ? l.solde.disponible : null
        };
      });
      lignes.push({ employee, annee, parType });
    });
  });
  return { types: types || [], annees: annees || [], lignes };
}

// ---------------------------------------------------------------------------
// Info retraite (retour du 21/10/2026). Nexus n'est PAS une caisse de retraite : aucun calcul de pension ni de trimestres validés (ils
// dépendent des salaires). Seulement des repères indicatifs et un renvoi vers les services officiels. Valeurs à faire valider :
// docs/regles-a-valider.md.
// ---------------------------------------------------------------------------

function dateISOValideRetraite(texte) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(texte || ''));
  if (!m) return false;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getFullYear() === Number(m[1]) && d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]);
}

/** Âge légal de départ et durée d'assurance requise selon la génération (réforme de 2023, loi du 14 avril 2023). Indicatif : des
 * dispositifs (carrière longue, handicap, inaptitude...) permettent un départ plus tôt. Retourne { annees, mois, trimestres, date } ou null. */
function ageLegalDepartRetraite(dateNaissance) {
  if (!dateISOValideRetraite(dateNaissance)) return null;
  const [annee, mois] = dateNaissance.split('-').map(Number);
  let annees = 64, moisSupp = 0, trimestres = 172;
  if (annee < 1961 || (annee === 1961 && mois < 9)) { annees = 62; moisSupp = 0; trimestres = 168; }
  else if (annee === 1961) { annees = 62; moisSupp = 3; trimestres = 169; }
  else if (annee === 1962) { annees = 62; moisSupp = 6; trimestres = 169; }
  else if (annee === 1963) { annees = 62; moisSupp = 9; trimestres = 170; }
  else if (annee === 1964) { annees = 63; moisSupp = 0; trimestres = 171; }
  else if (annee === 1965) { annees = 63; moisSupp = 3; trimestres = 172; }
  else if (annee === 1966) { annees = 63; moisSupp = 6; trimestres = 172; }
  else if (annee === 1967) { annees = 63; moisSupp = 9; trimestres = 172; }
  const naissance = parseISODateLocal(dateNaissance);
  const depart = new Date(naissance.getFullYear() + annees, naissance.getMonth() + moisSupp, naissance.getDate());
  return { annees, mois: moisSupp, trimestres, date: toISODate(depart) };
}

/** Réunit des périodes [debut, fin] (dates locales) en retirant les chevauchements ; retourne le nombre de jours couverts. */
function joursCouvertsParPeriodes(periodes) {
  const triees = periodes.filter(p => p.debut <= p.fin).sort((a, b) => a.debut - b.debut);
  let total = 0;
  let courant = null;
  triees.forEach(p => {
    if (!courant) { courant = { debut: p.debut, fin: p.fin }; return; }
    if (p.debut <= courant.fin) { if (p.fin > courant.fin) courant.fin = p.fin; return; }
    total += Math.round((courant.fin - courant.debut) / 86400000) + 1;
    courant = { debut: p.debut, fin: p.fin };
  });
  if (courant) total += Math.round((courant.fin - courant.debut) / 86400000) + 1;
  return total;
}

/** Carrière d'un salarié : périodes dans l'entreprise (d'après ses contrats, à défaut sa date d'embauche), périodes hors entreprise saisies
 * par lui, durées sans double compte. maxTrimestres : au plus un trimestre par période de trois mois (le nombre réellement validé dépend
 * des salaires : voir le relevé de carrière officiel). */
function resumerCarriere(employee, maintenant) {
  const aujourdhui = new Date((maintenant || new Date()).getFullYear(), (maintenant || new Date()).getMonth(), (maintenant || new Date()).getDate());
  const finParDefaut = dateISOValideRetraite(employee.dateDepart) ? parseISODateLocal(employee.dateDepart) : aujourdhui;
  const bornee = (fin) => (fin > aujourdhui ? aujourdhui : fin);
  const periodesEntreprise = [];
  const contrats = Array.isArray(employee.contrats) ? employee.contrats : [];
  contrats.forEach(c => {
    if (!dateISOValideRetraite(c.dateDebut)) return;
    const fin = dateISOValideRetraite(c.dateFin) ? parseISODateLocal(c.dateFin) : finParDefaut;
    periodesEntreprise.push({ debut: parseISODateLocal(c.dateDebut), fin: bornee(fin), type: c.typeContrat || '' });
  });
  if (!periodesEntreprise.length && dateISOValideRetraite(employee.dateEmbauche)) {
    periodesEntreprise.push({ debut: parseISODateLocal(employee.dateEmbauche), fin: bornee(finParDefaut), type: employee.typeContrat || '' });
  }
  const externes = (Array.isArray(employee.carriereExterne) ? employee.carriereExterne : [])
    .filter(p => dateISOValideRetraite(p.dateDebut) && dateISOValideRetraite(p.dateFin))
    .map(p => ({ debut: parseISODateLocal(p.dateDebut), fin: parseISODateLocal(p.dateFin) }));
  const enMois = (jours) => Math.round(jours / 30.4375);
  const dansEntreprise = { mois: enMois(joursCouvertsParPeriodes(periodesEntreprise)), periodes: periodesEntreprise.map(p => ({ debut: toISODate(p.debut), fin: toISODate(p.fin), type: p.type })) };
  const horsEntreprise = { mois: enMois(joursCouvertsParPeriodes(externes)) };
  const totalMois = dansEntreprise.mois + horsEntreprise.mois;
  return { dansEntreprise, horsEntreprise, totalMois, maxTrimestres: Math.floor(totalMois / 3) };
}

/** Contrôle une période de carrière hors entreprise saisie par le salarié ; retourne { ok, periode } ou { ok:false, error }. */
function validerPeriodeCarriere(saisie, maintenant) {
  const s = saisie || {};
  const employeur = String(s.employeur || '').trim().replace(/\s+/g, ' ');
  if (!employeur) return { ok: false, error: "Indiquez l'employeur (ou « Indépendant », « Étudiant »...)." };
  if (employeur.length > 120) return { ok: false, error: "Le nom de l'employeur est trop long (120 caractères au plus)." };
  if (!dateISOValideRetraite(s.dateDebut)) return { ok: false, error: 'La date de début est obligatoire et doit être une vraie date.' };
  if (!dateISOValideRetraite(s.dateFin)) return { ok: false, error: 'La date de fin est obligatoire et doit être une vraie date.' };
  if (s.dateFin < s.dateDebut) return { ok: false, error: 'La date de fin est avant la date de début.' };
  if (s.dateFin > toISODate(maintenant || new Date())) return { ok: false, error: 'Cette période doit être terminée : la date de fin ne peut pas être dans le futur.' };
  return { ok: true, periode: { id: s.id || generateId('car'), employeur, dateDebut: s.dateDebut, dateFin: s.dateFin, commentaire: String(s.commentaire || '').trim().slice(0, 300) } };
}

// ---------------------------------------------------------------------------
// Formation (retour du 21/10/2026) : demandes de formation financées par l'entreprise ou via le CPF, décidées par le manager ou le RH,
// avec les documents à préparer. Table formations (0075). Les délais CPF ci-dessous sont à faire valider (docs/regles-a-valider.md).
// ---------------------------------------------------------------------------

const FORMATION_STATUT_LIBELLES = { demandee: 'Demandée', acceptee: 'Acceptée', refusee: 'Refusée', realisee: 'Réalisée', annulee: 'Annulée' };
const FORMATION_FINANCEMENT_LIBELLES = { entreprise: "Financée par l'entreprise", cpf: 'Compte personnel de formation (CPF)' };

/** Contrôle et normalise la saisie d'une demande de formation. Retourne { ok, demande } ou { ok:false, error } (en français). */
/** Voiture de société (retour du 20/11/2026) : stockée dans la fiche du salarié (employee.voiture), sans table dédiée. */
const VOITURE_DETENTION_LIBELLES = { lld: 'Location longue durée (LLD)', loa: 'Location avec option d\'achat (LOA)', achat: 'Achat par l\'entreprise', autre: 'Autre' };
const VOITURE_ENERGIE_LIBELLES = { essence: 'Essence', diesel: 'Diesel', hybride: 'Hybride', electrique: 'Électrique', autre: 'Autre' };

/** Contrôle et nettoie la saisie d'une voiture de société. Retourne { ok: true, voiture } ou { ok: false, error }. */
function validerVoitureSociete(saisie) {
  const s = saisie || {};
  const texte = (v, max, nom) => {
    const t = String(v == null ? '' : v).trim().replace(/\s+/g, ' ');
    return t.length > max ? { erreur: `${nom} est trop long (${max} caractères au plus).` } : { t };
  };
  const marque = texte(s.marque, 60, 'La marque'); if (marque.erreur) return { ok: false, error: marque.erreur };
  const modele = texte(s.modele, 60, 'Le modèle'); if (modele.erreur) return { ok: false, error: modele.erreur };
  if (!marque.t) return { ok: false, error: 'Indiquez la marque du véhicule.' };
  if (!modele.t) return { ok: false, error: 'Indiquez le modèle du véhicule.' };
  const immat = texte(s.immatriculation, 20, "L'immatriculation"); if (immat.erreur) return { ok: false, error: immat.erreur };
  const loueur = texte(s.loueur, 100, 'Le nom du loueur'); if (loueur.erreur) return { ok: false, error: loueur.erreur };
  const numeroContrat = texte(s.numeroContrat, 60, 'Le numéro de contrat'); if (numeroContrat.erreur) return { ok: false, error: numeroContrat.erreur };
  const carte = texte(s.numeroCarteCarburant, 40, 'Le numéro de carte carburant'); if (carte.erreur) return { ok: false, error: carte.erreur };
  const notes = texte(s.notes, 1000, 'Les notes'); if (notes.erreur) return { ok: false, error: notes.erreur };
  const dateOk = (v) => /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(new Date(v + 'T00:00:00').getTime());
  const dateDebut = String(s.dateDebut || '').trim();
  const dateFin = String(s.dateFin || '').trim();
  if (dateDebut && !dateOk(dateDebut)) return { ok: false, error: 'La date de début du contrat est invalide.' };
  if (dateFin && !dateOk(dateFin)) return { ok: false, error: 'La date de fin du contrat est invalide.' };
  if (dateDebut && dateFin && dateFin < dateDebut) return { ok: false, error: 'La fin du contrat ne peut pas être avant son début.' };
  const nombre = (v, nom) => {
    const brut = String(v == null ? '' : v).trim().replace(/\s/g, '').replace(',', '.');
    if (brut === '') return { n: null };
    const n = Number(brut);
    return Number.isFinite(n) && n >= 0 ? { n } : { erreur: `${nom} doit être un nombre positif.` };
  };
  const kmAnnuel = nombre(s.kmAnnuel, 'Le kilométrage annuel'); if (kmAnnuel.erreur) return { ok: false, error: kmAnnuel.erreur };
  const kmDepart = nombre(s.kmDepart, 'Le kilométrage au départ'); if (kmDepart.erreur) return { ok: false, error: kmDepart.erreur };
  const detention = VOITURE_DETENTION_LIBELLES[s.detention] ? s.detention : 'lld';
  const energie = VOITURE_ENERGIE_LIBELLES[s.energie] ? s.energie : 'essence';
  return {
    ok: true,
    voiture: {
      marque: marque.t, modele: modele.t, immatriculation: immat.t.toUpperCase(), energie, detention,
      loueur: loueur.t, numeroContrat: numeroContrat.t, dateDebut, dateFin,
      kmAnnuel: kmAnnuel.n, kmDepart: kmDepart.n,
      carteCarburant: Boolean(s.carteCarburant), numeroCarteCarburant: Boolean(s.carteCarburant) ? carte.t : '',
      usagePrive: Boolean(s.usagePrive), notes: notes.t
    }
  };
}

function validerDemandeFormation(saisie) {
  const s = saisie || {};
  const intitule = String(s.intitule || '').trim().replace(/\s+/g, ' ');
  if (intitule.length < 3) return { ok: false, error: "Indiquez l'intitulé de la formation (3 caractères au moins)." };
  if (intitule.length > 150) return { ok: false, error: "L'intitulé est trop long (150 caractères au plus)." };
  const financement = s.financement === 'cpf' ? 'cpf' : (s.financement === 'entreprise' || !s.financement ? 'entreprise' : null);
  if (!financement) return { ok: false, error: 'Le mode de financement est invalide.' };
  const organisme = String(s.organisme || '').trim().replace(/\s+/g, ' ');
  if (organisme.length > 120) return { ok: false, error: "Le nom de l'organisme est trop long (120 caractères au plus)." };
  const dateDebut = String(s.dateDebut || '').trim();
  const dateFin = String(s.dateFin || '').trim();
  if (dateDebut && !dateISOValideRetraite(dateDebut)) return { ok: false, error: 'La date de début n\'est pas une date valide.' };
  if (dateFin && !dateISOValideRetraite(dateFin)) return { ok: false, error: 'La date de fin n\'est pas une date valide.' };
  if (dateFin && !dateDebut) return { ok: false, error: 'Indiquez aussi la date de début.' };
  if (dateDebut && dateFin && dateFin < dateDebut) return { ok: false, error: 'La date de fin est avant la date de début.' };
  const nombreOuNull = (valeur, libelle, max) => {
    if (valeur === '' || valeur == null) return { valeur: null };
    const n = typeof valeur === 'number' ? valeur : parseMontantFR(valeur);
    if (n === null || !Number.isFinite(n) || n < 0 || n > max) return { erreur: libelle + ' doit être un nombre positif (' + max + ' au plus).' };
    return { valeur: round2(n) };
  };
  const duree = nombreOuNull(s.dureeHeures, 'La durée en heures', 5000);
  if (duree.erreur) return { ok: false, error: duree.erreur };
  const cout = nombreOuNull(s.coutEstime, 'Le coût estimé', 1000000);
  if (cout.erreur) return { ok: false, error: cout.erreur };
  const lien = String(s.lien || '').trim();
  if (lien && (!/^https?:\/\/\S+$/i.test(lien) || lien.length > 500)) return { ok: false, error: 'Le lien doit commencer par http:// ou https://.' };
  const motif = String(s.motif || '').trim();
  if (motif.length > 1000) return { ok: false, error: 'Le motif est trop long (1000 caractères au plus).' };
  return { ok: true, demande: { intitule, organisme, financement, pendantTempsTravail: s.pendantTempsTravail !== false, dateDebut, dateFin, dureeHeures: duree.valeur, coutEstime: cout.valeur, lien, motif } };
}

/** Délai de prévenance d'une formation CPF suivie pendant le temps de travail : la demande d'autorisation d'absence doit parvenir à l'employeur
 * au moins 60 jours avant le début si la formation dure moins de 6 mois, 120 jours à partir de 6 mois (valeurs à faire valider). Retourne null
 * sans date de début. */
function delaiPrevenanceCpf(dateDebut, dateFin, maintenant) {
  if (!dateISOValideRetraite(dateDebut)) return null;
  const debut = parseISODateLocal(dateDebut);
  const aujourdhui = new Date((maintenant || new Date()).getFullYear(), (maintenant || new Date()).getMonth(), (maintenant || new Date()).getDate());
  let requisJours = 60;
  if (dateISOValideRetraite(dateFin)) {
    const finSixMois = new Date(debut.getFullYear(), debut.getMonth() + 6, debut.getDate());
    if (parseISODateLocal(dateFin) >= finSixMois) requisJours = 120;
  }
  const joursAvantDebut = Math.round((debut - aujourdhui) / 86400000);
  const limite = new Date(debut.getTime()); limite.setDate(limite.getDate() - requisJours);
  return { requisJours, joursAvantDebut, dateLimite: toISODate(limite), respecte: joursAvantDebut >= requisJours };
}

/** Droits sur une demande, côté site (le serveur applique les mêmes règles, 0075). */
function peutDeciderFormation(user, demande, estManagerDuSalarie) {
  if (!user || !demande) return false;
  const decideur = hasPermission(user, PERMISSIONS.GERER_ENTRETIENS) || Boolean(estManagerDuSalarie);
  if (!decideur) return false;
  return demande.employeeId !== user.id || user.role === ROLES.PROPRIETAIRE;
}

/** Texte d'un document à préparer (lettre) : { titre, paragraphes[] }. type : 'demande' (toute demande), 'absence-cpf' (autorisation
 * d'absence CPF pendant le temps de travail), 'reponse' (accord ou refus adressé au salarié). */
function genererDocumentFormation({ type, demande, employee, entreprise, decideur, maintenant }) {
  const jour = formatDate(toISODate(maintenant || new Date()));
  const nom = ((employee.prenom || '') + ' ' + (employee.nom || '')).trim();
  const societe = (entreprise && entreprise.raisonSociale) || "l'entreprise";
  const periode = demande.dateDebut ? (demande.dateFin ? 'du ' + formatDate(demande.dateDebut) + ' au ' + formatDate(demande.dateFin) : 'à partir du ' + formatDate(demande.dateDebut)) : '';
  const organisme = demande.organisme ? ' dispensée par ' + demande.organisme : '';
  const duree = demande.dureeHeures != null ? ' (' + String(demande.dureeHeures).replace('.', ',') + ' heures)' : '';
  const formationSansPeriode = '« ' + demande.intitule + ' »' + organisme + duree;
  const formation = formationSansPeriode + (periode ? ', ' + periode : '');
  const entete = [nom + (employee.poste ? ', ' + employee.poste : ''), societe, 'Le ' + jour];

  if (type === 'reponse') {
    const accord = demande.statut === 'acceptee' || demande.statut === 'realisee';
    return {
      titre: 'Réponse à votre demande de formation',
      paragraphes: [
        (decideur || societe),
        'Le ' + jour,
        'À l\'attention de ' + nom,
        'Objet : réponse à votre demande de formation',
        'Bonjour ' + (employee.prenom || '') + ',',
        accord
          ? 'Votre demande de formation ' + formation + ' est acceptée.' + (demande.financement === 'entreprise' && demande.coutEstime != null ? ' Son coût estimé à ' + formatCurrencyFR(demande.coutEstime) + ' sera pris en charge par l\'entreprise.' : '') + (demande.decisionMotif ? ' ' + demande.decisionMotif : '')
          : 'Nous ne pouvons pas donner une suite favorable à votre demande de formation ' + formation + '.' + (demande.decisionMotif ? ' Motif : ' + demande.decisionMotif + '.' : ''),
        'Nous restons à votre disposition pour en discuter.',
        'Cordialement,',
        decideur || societe
      ]
    };
  }

  const financement = demande.financement === 'cpf'
    ? 'Je compte la financer avec les droits acquis sur mon compte personnel de formation (CPF).' + (demande.pendantTempsTravail === false ? ' Elle se déroulerait en dehors de mon temps de travail.' : ' Elle se déroulerait pendant mon temps de travail.')
    : 'Je sollicite sa prise en charge par l\'entreprise' + (demande.coutEstime != null ? ', pour un coût estimé à ' + formatCurrencyFR(demande.coutEstime) : '') + '.';

  if (type === 'absence-cpf') {
    const delai = delaiPrevenanceCpf(demande.dateDebut, demande.dateFin, maintenant);
    return {
      titre: "Demande d'autorisation d'absence (CPF)",
      paragraphes: [
        ...entete,
        "Objet : demande d'autorisation d'absence pour une formation suivie au titre du compte personnel de formation",
        'Madame, Monsieur,',
        'Conformément aux dispositions du code du travail relatives au compte personnel de formation, je vous demande l\'autorisation de m\'absenter pendant mon temps de travail ' + (periode || '(dates à préciser)') + ' pour suivre la formation ' + formationSansPeriode + '.',
        delai ? 'Cette demande vous est adressée ' + Math.max(delai.joursAvantDebut, 0) + ' jours avant le début de la formation (délai à respecter : ' + delai.requisJours + ' jours).' : '',
        'Vous disposez de 30 jours calendaires à compter de la réception de cette demande pour me répondre ; à défaut de réponse dans ce délai, votre accord est réputé acquis.',
        demande.motif ? 'Objectif de cette formation : ' + demande.motif : '',
        'Veuillez agréer, Madame, Monsieur, l\'expression de mes salutations distinguées.',
        nom
      ].filter(Boolean)
    };
  }

  return {
    titre: 'Demande de formation',
    paragraphes: [
      ...entete,
      'Objet : demande de formation',
      'Madame, Monsieur,',
      'Je souhaite suivre la formation ' + formation + '.',
      financement,
      demande.motif ? 'Cette formation répond à l\'objectif suivant : ' + demande.motif : '',
      'Je reste à votre disposition pour en discuter et vous remercie de votre réponse.',
      'Veuillez agréer, Madame, Monsieur, l\'expression de mes salutations distinguées.',
      nom
    ].filter(Boolean)
  };
}

function daysBetween(a, b) {
  return Math.round((b.getTime() - a.getTime()) / 86400000);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Acquisition automatique des droits à congé pour un salarié et un type donné,
 * au prorata de l'ancienneté dans l'année, du temps de travail, et selon le
 * mode d'acquisition défini sur le type (mensuelle / annuelle / illimitée).
 * Simplification volontaire : les règles exactes varient selon la convention
 * collective ; ce moteur fournit une base paramétrable, pas un calcul légal figé.
 */
/** §correctif bug sweep 19/08/2026 : getCompteurPeriodBounds/calculateAcquisition reçoivent
 * `refDate` sous 3 formes différentes selon l'appelant (undefined, un objet Date déjà construit,
 * ou une chaîne "YYYY-MM-DD" — ex. `monthEnd` passé depuis getPaieAnomalies) — `new Date(refDate)`
 * traitait une chaîne comme un horodatage UTC, décalant d'un jour dans les fuseaux derrière UTC et
 * faussant l'acquisition mensuelle calculée pour la Préparation de paie. */
function toRefDate(refDate) {
  if (!refDate) return new Date();
  if (refDate instanceof Date) return refDate;
  return parseISODateLocal(refDate);
}

/** Bornes [periodStart, periodEnd] de la période de compteur EN COURS pour une date de clôture
 * 'MM-JJ' donnée (ex. '05-31'), à un instant refDate — §5 sprint amélioration. Si refDate tombe
 * avant la clôture de cette année, on est encore dans la période ouverte l'année précédente. */
function getCompteurPeriodBounds(dateClotureMMJJ, refDate) {
  const [month, day] = dateClotureMMJJ.split('-').map(Number);
  const now = toRefDate(refDate);
  // Jours entiers : un `now` à 14 h le jour de la clôture dépassait la clôture à minuit et basculait déjà dans la période suivante.
  const jour = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const clotureThisYear = new Date(now.getFullYear(), month - 1, day);
  if (jour <= clotureThisYear) {
    return { periodStart: new Date(now.getFullYear() - 1, month - 1, day + 1), periodEnd: clotureThisYear };
  }
  return { periodStart: new Date(now.getFullYear(), month - 1, day + 1), periodEnd: new Date(now.getFullYear() + 1, month - 1, day) };
}

/** Ancienneté en années (nombres décimaux) à une date de référence — même convention que le
 * critère d'éligibilité 'anciennete' (isLeaveTypeEligibleForEmployee), pour rester cohérent : une
 * ancienneté qui rend éligible à un type doit être calculée de la même façon que celle qui
 * détermine SON palier. */
function calculateAncienneteYears(employee, refDate) {
  if (!employee.dateEmbauche) return 0;
  // Années civiles entières + fraction de l'année en cours (revue du 13/10/2026) : l'ancien calcul en jours / 365,25 donnait
  // 4,9993 le jour d'un 5e anniversaire et faisait manquer les paliers d'ancienneté d'un jour. Ici le jour de l'anniversaire
  // vaut exactement un entier ; l'heure du jour est ignorée.
  const now = toRefDate(refDate);
  const debut = parseISODateLocal(employee.dateEmbauche);
  const jour = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (!(jour > debut)) return 0;
  const anniversaire = (n) => new Date(debut.getFullYear() + n, debut.getMonth(), debut.getDate()); // 29 février : 1er mars les années non bissextiles
  let annees = jour.getFullYear() - debut.getFullYear();
  if (anniversaire(annees) > jour) annees--;
  const dernier = anniversaire(annees);
  const suivant = anniversaire(annees + 1);
  return annees + (jour - dernier) / (suivant - dernier);
}

/** §7.18 : nombreAnnuel effectif, remplacé par le palier d'ancienneté le plus haut ATTEINT si le
 * type en définit (voir makeEmptyLeaveType) — sinon nombreAnnuel s'applique tel quel. */
function resolveAncienneteAcquisAnnuel(leaveType, employee, refDate) {
  const paliers = leaveType.paliersAnciennete || [];
  if (!paliers.length) return Number(leaveType.nombreAnnuel) || 0;
  const years = calculateAncienneteYears(employee, refDate);
  // Un palier peut être réservé à une catégorie de salarié (Cadre, Non cadre...) : sans catégorie (vide), il concerne tout le monde.
  const categorieId = getEffectiveCategorieSalarieId(employee, DB.getSettings().categoriesSalarie);
  const applicables = paliers.filter(p => !p.categorieSalarieId || p.categorieSalarieId === categorieId);
  // Le palier le plus élevé ATTEINT s'applique ; à ancienneté égale, celui propre à la catégorie du salarié passe avant celui de « toutes les catégories ».
  const atteints = applicables.filter(p => years >= Number(p.ancienneteMin))
    .sort((a, b) => (Number(b.ancienneteMin) - Number(a.ancienneteMin)) || (Number(Boolean(b.categorieSalarieId)) - Number(Boolean(a.categorieSalarieId))));
  // Audit du 26/11/2026 : sous le premier palier, la base annuelle (nombreAnnuel) s'applique au lieu de 0 (« 25 jours, puis 27 à partir de 15 ans » ne laisse plus personne sans droit).
  return atteints.length ? Number(atteints[0].jours) || 0 : (Number(leaveType.nombreAnnuel) || 0);
}

// §"Simulateur convention collective" (roadmap différenciation #9, PILOTE du 01/09/2026, une seule
// convention codée pour l'instant — Syntec) : contrairement à paliersAnciennete ci-dessus (réglage
// générique par ENTREPRISE, un seul jeu de paliers pour tous les salariés du type), une convention
// collective s'applique par SALARIÉ (employee.conventionCollective, voir openEmployeeModal) — deux
// salariés de la même entreprise peuvent relever de conventions différentes. D'où un moteur séparé,
// jamais mélangé avec paliersAnciennete : le bonus calculé ici s'AJOUTE au résultat de
// resolveAncienneteAcquisAnnuel (voir calculateAcquisition), il ne le remplace jamais.
//
// Un salarié dont la convention ne correspond à aucune clé ci-dessous (l'immense majorité aujourd'hui
// — 178 des 179 conventions du référentiel n'ont encore aucune règle codée) n'est JAMAIS affecté :
// comportement strictement inchangé pour tout le monde sauf les salariés réellement sous Syntec.
//
// Syntec (IDCC 1486) — Article 5.1 "Congés d'ancienneté" (vérifié le 01/09/2026 via Légifrance et
// plusieurs sources professionnelles concordantes — LégiSocial, Juritravail, Fédération Syntec) :
// jours OUVRÉS supplémentaires en plus des congés payés légaux, NON CUMULATIFS (seul le palier le
// plus haut atteint compte, jamais la somme des paliers passés) : +1j après 5 ans, +2j après 10 ans,
// +3j après 15 ans, +4j après 20 ans d'ancienneté. L'ancienneté se compte normalement à l'ouverture
// de la période de référence des congés (1er mai par défaut) — approximée ici par calculateAncienneteYears
// à la date de référence du calcul, cohérent avec le reste de ce fichier (voir resolveAncienneteAcquisAnnuel
// ci-dessus, même principe). ESTIMATION INDICATIVE — à confirmer avec votre expert-comptable/juriste
// avant toute application en paie, exactement comme les autres calculs légaux de ce fichier.
const CONVENTION_COLLECTIVE_RULES = {
  '1486': {
    nom: 'Syntec',
    congesAnciennete: [
      { anneesMin: 5, joursSupplementaires: 1 },
      { anneesMin: 10, joursSupplementaires: 2 },
      { anneesMin: 15, joursSupplementaires: 3 },
      { anneesMin: 20, joursSupplementaires: 4 }
    ]
  }
};

// Le champ employee.conventionCollective est un texte libre formaté "Nom (IDCC XXXX)" (voir
// formatConventionCollective, DEFAULT_SETTINGS.conventionsCollectives) — jamais un id stable. On
// extrait le code IDCC de ce texte plutôt que de rapprocher par nom (plus robuste : le nom affiché
// peut varier légèrement, le code IDCC ne varie jamais pour une même convention).
function getConventionCollectiveIdccCode(conventionCollectiveLabel) {
  const match = (conventionCollectiveLabel || '').match(/IDCC\s*(\d+)/i);
  return match ? match[1] : null;
}

/** §retour Betty du 16/09/2026 ("trier les conventions collectives par numéro d'IDCC") : tri
 * croissant par numéro — "Aucune" et toute convention personnalisée sans numéro (jamais formatée
 * "Nom (IDCC XXXX)", voir formatConventionCollective) vont en fin de liste, dans leur ordre
 * d'origine entre elles (tri stable). Appliqué à la lecture (DB.getSettings) plutôt que sur
 * DEFAULT_SETTINGS.conventionsCollectives lui-même : une entreprise dont la liste est déjà
 * persistée dans un autre ordre (voir le rattrapage juste après) doit aussi en profiter, pas
 * seulement les nouvelles entreprises. */
/** §retour Betty du 28/09/2026 ("pourquoi deux Syntec, je pense que le premier suffit") : la
 * suggestion de convention depuis le SIRET (bindEntrepriseFields, app.js) construisait jusqu'ici son
 * libellé à partir du titre renvoyé par l'API gouvernementale, qui peut différer de l'intitulé déjà
 * présent dans le catalogue pour le MÊME code IDCC (ex. "Syntec" côté API contre "Bureaux d'études
 * techniques (Syntec)" côté catalogue) — deux chaînes distinctes pour la même convention, jamais
 * dédoublonnées par un simple Set. Ce correctif (voir bindEntrepriseFields) évite toute NOUVELLE
 * confirmation en double ; ceci nettoie ce qui a déjà pu être ajouté en double AVANT lui, à la
 * LECTURE seulement (jamais persisté), comme le tri juste en dessous — s'auto-corrige sans
 * dépendre d'un drapeau de migration "une seule fois", donc sans risque si un doublon d'une autre
 * origine apparaissait un jour. Garde la première occurrence de chaque IDCC (déjà triée par IDCC
 * croissant par l'appelant ci-dessous, donc l'entrée du catalogue officiel plutôt qu'un ajout manuel
 * arrivé après) ; une entrée sans IDCC reconnaissable (convention personnalisée en texte libre)
 * n'est jamais concernée, jamais retirée. */
function dedupeConventionsCollectivesParIdcc(list) {
  const vus = new Set();
  return list.filter(c => {
    const code = getConventionCollectiveIdccCode(c);
    if (!code) return true;
    if (vus.has(code)) return false;
    vus.add(code);
    return true;
  });
}

function sortConventionsCollectivesParIdcc(list) {
  return list.slice().sort((a, b) => {
    const codeA = Number(getConventionCollectiveIdccCode(a));
    const codeB = Number(getConventionCollectiveIdccCode(b));
    if (!codeA && !codeB) return 0;
    if (!codeA) return 1;
    if (!codeB) return -1;
    return codeA - codeB;
  });
}

function getConventionCollectiveCongesAncienneteBonus(employee, leaveType, refDate) {
  if (!leaveTypeNameMatches(leaveType.nom, 'Congés payés')) return 0;
  const idcc = getConventionCollectiveIdccCode(employee.conventionCollective);
  const regle = idcc && CONVENTION_COLLECTIVE_RULES[idcc];
  if (!regle || !regle.congesAnciennete) return 0;
  // L'article exprime le bonus en jours OUVRÉS précisément — l'ajouter tel quel à un compteur réglé
  // en jours ouvrables mélangerait deux unités différentes (1 jour ouvré ≠ 1 jour ouvrable). Plutôt
  // qu'une conversion approximative, le bonus ne s'applique que si le type est déjà en jours ouvrés
  // (valeur par défaut de tout nouveau type, voir makeEmptyLeaveType) — plus sûr qu'un mauvais calcul.
  if (leaveType.uniteDecompte !== 'ouvres') return 0;
  const years = calculateAncienneteYears(employee, refDate);
  const atteints = regle.congesAnciennete.filter(p => years >= p.anneesMin).sort((a, b) => b.anneesMin - a.anneesMin);
  return atteints.length ? atteints[0].joursSupplementaires : 0;
}

/** §retour Betty du 22/09/2026 (point 3.2, "bloc Enfants") : la bonification légale du congé
 * "Enfant malade" (3 jours ouvrés, portés à 5 si un enfant a moins d'1 an, OU si le salarié a au
 * moins 3 enfants de moins de 16 ans à charge — Art. L1225-61) restait documentée comme non
 * automatisée (voir seedLeaveTypes) faute de données sur les enfants du salarié. employee.enfants
 * (prénom + date de naissance, voir makeEmptyEmployee) permet désormais ce calcul, avec le même
 * patron que getConventionCollectiveCongesAncienneteBonus ci-dessus (un bonus ADDITIF, jamais un
 * remplacement du nombre de jours de base). Recalculé à CHAQUE appel depuis l'âge réel des enfants
 * à `refDate` — jamais figé une fois attribué : un enfant qui dépasse 1 an ou un salarié dont le 3e
 * enfant atteint 16 ans reperd la bonification l'année suivante, comme l'exige la loi. */
function getEnfantMaladeBonus(employee, leaveType, refDate) {
  if (!leaveTypeNameMatches(leaveType.nom, 'Enfant malade')) return 0;
  const enfants = employee.enfants || [];
  if (!enfants.length) return 0;
  const ages = enfants.map(enfant => calculateAgeAt(enfant.dateNaissance, refDate)).filter(age => age !== null && age >= 0);
  const unEnfantMoinsDunAn = ages.some(age => age < 1);
  const troisEnfantsMoinsDe16Ans = ages.filter(age => age < 16).length >= 3;
  return (unEnfantMoinsDunAn || troisEnfantsMoinsDe16Ans) ? 2 : 0;
}

/** §correctif retour QA du 27/08/2026 (point 7.16) : nombre de jours calendaires, dans
 * [periodStart, periodEnd], couverts par une demande VALIDÉE d'un type marqué
 * suspendAcquisitionAutresCompteurs (voir makeEmptyLeaveType) — jamais calculé si allRequests/
 * allLeaveTypes ne sont pas fournis (0, comportement strictement inchangé), voir calculateAcquisition. */
function countSuspendedAcquisitionDays(employee, periodStart, periodEnd, allRequests, allLeaveTypes) {
  if (!allRequests || !allLeaveTypes) return 0;
  const suspendingTypeIds = new Set(allLeaveTypes.filter(t => t.suspendAcquisitionAutresCompteurs).map(t => t.id));
  if (!suspendingTypeIds.size) return 0;
  let days = 0;
  allRequests.forEach(r => {
    if (r.employeeId !== employee.id || r.statut !== 'Validé' || !suspendingTypeIds.has(r.typeId)) return;
    if (!r.dateDebut || !r.dateFin) return;
    const reqStart = parseISODateLocal(r.dateDebut);
    const reqEnd = parseISODateLocal(r.dateFin);
    const clippedStart = reqStart < periodStart ? periodStart : reqStart;
    const clippedEnd = reqEnd > periodEnd ? periodEnd : reqEnd;
    if (clippedStart > clippedEnd) return;
    days += daysBetween(clippedStart, clippedEnd) + 1;
  });
  return days;
}

/** §correctif retour QA du 27/08/2026 (trouvé en corrigeant le point 1) : nombre de mois CALENDAIRES
 * ENTIÈREMENT écoulés entre periodStart et periodEnd inclus — l'ancien calcul (simple différence
 * d'index de mois, -1 si le quantième de fin est inférieur à celui de début) sous-comptait TOUJOURS
 * d'un mois une période pile de 12 mois calendaires (ex. 1er juin au 31 mai) : 30 jours de CP
 * devenaient 27,5. Un mois ne compte comme entièrement écoulé que lorsque periodEnd atteint la
 * veille de l'anniversaire mensuel suivant (ex. 1er juin + 1 mois - 1 jour = 30 juin : juin compte
 * dès le 30 juin, pas seulement à partir du 1er juillet) — addMonths gère déjà le débordement de fin
 * de mois (ex. 31 janvier + 1 mois = 28/29 février), donc cette définition reste correcte même pour
 * une clôture configurée un jour qui n'existe pas dans tous les mois. Auto-corrective par petites
 * boucles (l'estimation de départ n'est jamais fausse de plus d'un mois) plutôt qu'une formule
 * fermée plus difficile à vérifier à l'œil. */
function countFullMonthsElapsed(periodStart, periodEnd) {
  let months = (periodEnd.getFullYear() - periodStart.getFullYear()) * 12 + (periodEnd.getMonth() - periodStart.getMonth());
  while (months > 0 && addDays(addMonths(periodStart, months), -1) > periodEnd) months -= 1;
  while (addDays(addMonths(periodStart, months + 1), -1) <= periodEnd) months += 1;
  return Math.max(0, months);
}

/** periodOverride ({periodStart, periodEnd}) : borne le calcul à une période de clôture personnalisée
 * (§5) au lieu de l'année civile par défaut — utilisé uniquement quand leaveType.dateClotureCompteur
 * est renseigné (voir getLeaveBalance), sinon comportement strictement inchangé.
 * allRequests/allLeaveTypes (§7.16, optionnels) : permettent de suspendre l'acquisition pendant une
 * absence validée d'un type marqué suspendAcquisitionAutresCompteurs — omis, le calcul reste
 * strictement celui d'avant ce correctif (voir countSuspendedAcquisitionDays). */
function calculateAcquisition(employee, leaveType, refDate, periodOverride, allRequests, allLeaveTypes) {
  if (!leaveType || leaveType.illimite || leaveType.acquisition === 'Illimitée') return Infinity;

  const now = toRefDate(refDate);
  const yearStart = periodOverride ? periodOverride.periodStart : new Date(now.getFullYear(), 0, 1);
  const yearEnd = periodOverride ? periodOverride.periodEnd : new Date(now.getFullYear(), 11, 31);
  const hireDate = employee.dateEmbauche ? parseISODateLocal(employee.dateEmbauche) : yearStart;
  const periodStart = hireDate > yearStart ? hireDate : yearStart;
  const departDate = employee.dateDepart ? parseISODateLocal(employee.dateDepart) : null;
  // Clamp à yearEnd : sans periodOverride, `now` tombe toujours dans [yearStart,yearEnd] par
  // construction (même année civile) — ce clamp ne change donc rien au comportement par défaut,
  // il ne devient utile qu'avec un periodOverride dont la borne de fin dépasse "aujourd'hui"
  // (ex. clôture au 31 mai alors qu'on est en janvier : la période en cours court jusqu'en mai
  // prochain, mais on ne peut évidemment pas compter des jours pas encore vécus).
  const periodEnd = departDate && departDate < now ? departDate : (now < yearEnd ? now : yearEnd);

  if (periodStart > periodEnd) return 0;

  // §correctif retour QA du 27/08/2026 (point 2.4, confirmé par l'expert-comptable) : la réduction
  // au pourcentage d'activité ne s'applique plus uniformément à tous les types — voir
  // resolveProratisationTempsPartiel et le commentaire de proratisationTempsPartiel (makeEmptyLeaveType).
  const rawActivityRatio = (Number(employee.pourcentageActivite) || 100) / 100;
  const proratisation = resolveProratisationTempsPartiel(leaveType);
  const activityRatio = proratisation === 'aucune' ? 1
    : proratisation === 'exclu' ? (rawActivityRatio >= 1 ? 1 : 0)
    : rawActivityRatio;
  // §"Simulateur convention collective" (roadmap différenciation #9, 01/09/2026) : le bonus de
  // congés d'ancienneté propre à la convention collective du salarié (voir
  // getConventionCollectiveCongesAncienneteBonus ci-dessus) s'ajoute au résultat déjà déterminé par
  // les paliers d'ancienneté génériques de l'entreprise — jamais l'inverse, un salarié sans
  // convention couverte (l'immense majorité) obtient exactement resolveAncienneteAcquisAnnuel comme
  // avant (bonus toujours à 0 dans ce cas).
  const annualAmount = resolveAncienneteAcquisAnnuel(leaveType, employee, now) + getConventionCollectiveCongesAncienneteBonus(employee, leaveType, now) + getEnfantMaladeBonus(employee, leaveType, now);

  // §correctif retour QA du 27/08/2026 (point 7.16, confirmé par l'expert-comptable) : une absence
  // validée d'un type marqué suspendAcquisitionAutresCompteurs réduit le nombre de jours "travaillés"
  // du calcul, exactement comme le ferait un employeur qui ne compterait pas cette période comme du
  // temps de travail effectif — jamais d'effet si allRequests/allLeaveTypes ne sont pas fournis.
  const totalDaysInPeriod = daysBetween(periodStart, periodEnd) + 1;
  const joursSuspendus = countSuspendedAcquisitionDays(employee, periodStart, periodEnd, allRequests, allLeaveTypes);
  const suspensionRatio = totalDaysInPeriod > 0 ? Math.max(0, (totalDaysInPeriod - joursSuspendus) / totalDaysInPeriod) : 1;

  if (leaveType.acquisition === 'Mensuelle') {
    const monthsElapsed = countFullMonthsElapsed(periodStart, periodEnd);
    return round2(monthsElapsed * (annualAmount / 12) * activityRatio * suspensionRatio);
  }

  // §retour Betty du 22/09/2026 (défaut 1.2, "les droits annuels sont affichés au prorata du temps
  // écoulé") : un droit natureAcquisition === 'ouverte' (événements familiaux, enfant malade,
  // formation — voir seedLeaveTypes et le commentaire de natureAcquisition, makeEmptyLeaveType) est
  // légalement disponible en INTÉGRALITÉ dès le premier jour de la période (periodStart <= periodEnd
  // ci-dessus suffit déjà à établir que le salarié était bien présent à un moment de l'année) —
  // jamais accumulé au fil du temps écoulé, contrairement aux congés payés/RTT/ancienneté
  // ('progressive', comportement historique juste en dessous). activityRatio/suspensionRatio
  // restent appliqués tels quels : cette distinction ne porte que sur le temps ÉCOULÉ dans l'année,
  // une question différente du temps de travail ou d'une suspension d'acquisition.
  if (leaveType.natureAcquisition === 'ouverte') {
    return round2(annualAmount * activityRatio * suspensionRatio);
  }

  // Acquisition annuelle progressive : prorata du nombre de jours travaillés sur l'année.
  const daysInYear = daysBetween(yearStart, yearEnd) + 1;
  const daysWorked = totalDaysInPeriod;
  const prorata = Math.min(Math.max(daysWorked / daysInYear, 0), 1);
  return round2(annualAmount * prorata * activityRatio * suspensionRatio);
}

/** Ids des types de congé/absence portant EXACTEMENT ce nom — utilisé partout où un calcul doit
 * s'ancrer sur un type "connu" (RTT/Congés payés/Maladie) plutôt que sur un id, qui varie d'une
 * entreprise à l'autre. Un seul endroit pour cet idiome, repris par calculateAbsenteeismRate,
 * getLeaveBalance et getPaieRows (app.js) — auparavant recopié séparément à chacun de ces 3 sites. */
/** Rapprochement tolérant par nom (insensible à la casse/aux espaces, accepte un suffixe du type
 * "RTT 2026") : un simple `===` cassait silencieusement dès qu'une entreprise renommait légèrement
 * son type (ex. "RTT" → "RTT 2026" lors d'un changement de millésime), faisant disparaître ces
 * jours de la préparation de paie sans aucune anomalie signalée. Reste une heuristique par nom, pas
 * un vrai identifiant stable — un renommage complet (ex. "RTT" → "Récupération") échapperait
 * toujours à ce rapprochement ; seul un champ dédié réglerait ça durablement. */
/** Audit du 26/11/2026 : un motif touchant à la santé (maladie, accident, maternité...) ne sort jamais de Nexus vers un canal partagé (Slack, Teams, Google Chat, calendrier .ics) :
 * ces canaux affichent « Absence ». Un type peut aussi être marqué confidentiel à la main (leaveType.confidentiel). La même liste est reprise dans supabase/functions/calendar-feed/index.ts. */
const MOTS_MOTIF_CONFIDENTIEL = ['maladie', 'arrêt', 'arret', 'accident', 'santé', 'sante', 'médic', 'medic', 'hospital', 'handicap', 'maternité', 'maternite', 'paternité', 'paternite', 'thérapeut', 'therapeut'];
function motifAbsenceConfidentiel(leaveType) {
  if (!leaveType) return false;
  if (leaveType.confidentiel === true) return true;
  const nom = String(leaveType.nom || '').toLowerCase();
  return MOTS_MOTIF_CONFIDENTIEL.some(mot => nom.includes(mot));
}
/** Libellé d'un type d'absence pour un canal partagé : « Absence » si le motif est confidentiel. */
function libelleAbsencePartage(leaveType) {
  return motifAbsenceConfidentiel(leaveType) ? 'Absence' : (leaveType ? leaveType.nom : '—');
}

/** Audit du 26/11/2026 (lot B) : valeurs légales codées dans Nexus ou réglées dans les paramètres, chacune avec sa source, sa date d'effet et la date de dernière vérification.
 * dateVerification vide = jamais vérifiée (traitée comme à vérifier). Une valeur est « validée » seulement quand l'entreprise l'a confirmée (expert-comptable, juriste) dans Paramètres ;
 * sinon elle porte la mention « valeur par défaut non validée ». La date de vérification est celle où la source a été relue pour la dernière fois, pas la date de validation. */
const VALEURS_LEGALES = [
  { id: 'smic', libelle: 'SMIC brut mensuel (35 h) : 1 867,02 € depuis le 01/06/2026', source: 'Arrêté du 22 mai 2026 relatif au relèvement du SMIC (ministère du Travail)', dateEffet: '2026-06-01', dateVerification: '2026-12-03', reglage: 'smicMensuelBrut' },
  { id: 'ij-plafond', libelle: 'Plafond des IJ maladie : 1,4 SMIC (1,8 avant le 01/04/2025)', source: 'Décret n° 2025-160 du 20/02/2025, art. R323-4 du Code de la sécurité sociale', dateEffet: '2025-04-01', dateVerification: '2026-11-26' },
  { id: 'entretien-4-8', libelle: 'Entretien de parcours tous les 4 ans, bilan récapitulatif tous les 8 ans', source: 'Loi n° 2025-989 du 24/10/2025', dateEffet: '2025-10-24', dateVerification: '2026-11-26', reglage: 'entretienProfessionnelPeriodiciteAnnees' },
  { id: 'seuils-effectif', libelle: 'Seuils d\'effectif 11, 50 et 250 salariés', source: 'Loi PACTE n° 2019-486 du 22/05/2019, Code du travail', dateEffet: '2020-01-01', dateVerification: '2026-09-01' },
  { id: 'ij-carence', libelle: 'Carence de 3 jours des IJ maladie', source: 'Code de la sécurité sociale, art. R323-1', dateEffet: '', dateVerification: '' },
  { id: 'maintien-salaire', libelle: 'Maintien de salaire en cas de maladie (90 % puis 66,66 %, carence de 7 jours)', source: 'Code du travail, art. L1226-1 et D1226-1 à D1226-8', dateEffet: '', dateVerification: '', reglage: 'carenceMaintienMaladieJours' },
  { id: 'conges-payes', libelle: 'Acquisition des congés payés (2,5 jours ouvrables par mois, 30 par an)', source: 'Code du travail, art. L3141-3 et suivants', dateEffet: '', dateVerification: '' }
];

/** Statut de chaque valeur légale : validée ou non, ancienneté de la vérification, alerte quand elle dépasse le délai réglé (12 mois par défaut). */
function getValeursLegalesStatus(settings, refDate) {
  const suivi = (settings && settings.valeursLegalesSuivi) || {};
  const mois = Number(settings && settings.valeursLegalesAlerteMois) > 0 ? Number(settings.valeursLegalesAlerteMois) : 12;
  const ref = toRefDate(refDate);
  const limite = toISODate(new Date(ref.getFullYear(), ref.getMonth() - mois, ref.getDate()));
  return VALEURS_LEGALES.map(v => {
    const s = suivi[v.id] || {};
    const verifieLe = s.verifieLe || v.dateVerification || '';
    return Object.assign({}, v, {
      statut: s.valideLe ? 'validee' : 'non_validee',
      validePar: s.validePar || '', valideLe: s.valideLe || '',
      dateVerification: verifieLe,
      aVerifier: !verifieLe || verifieLe < limite
    });
  });
}

function leaveTypeNameMatches(nom, target) {
  const n = (nom || '').trim().toLowerCase();
  const t = target.trim().toLowerCase();
  return n === t || n.startsWith(t + ' ');
}

/** §retour Betty du 16/09/2026 : les 7 types d'événements familiaux regroupés sur la couleur
 * d'"Exceptionnel" (voir DB.getLeaveTypes ci-dessus) — même liste réutilisée par
 * renderAbsenceCalendarBoard (app.js) pour aussi les retirer de la légende (devenue redondante
 * puisqu'ils partagent désormais tous la même couleur qu'"Exceptionnel" dans cette légende). Un
 * seul endroit pour cette liste, jamais recopiée séparément entre data.js et app.js. */
const NOMS_EVENEMENTS_FAMILIAUX_UNIFIES = ['Mariage / PACS', 'Mariage d\'un enfant', 'Décès', 'Décès d\'un enfant', 'Annonce de handicap ou maladie grave d\'un enfant', 'Enfant malade', 'Naissance / adoption'];

/** §retour Betty du 11/09/2026 (point 4.1, "arrêts de travail") : mêmes limites que le
 * rapprochement par nom ci-dessus (un renommage complet du type y échapperait) — utilisé pour
 * savoir si une demande DOIT porter des informations d'arrêt (type d'arrêt/subrogation, voir
 * request.arretTravail) et si "Attestation de salaire" doit être proposée sur cette ligne. */
function isArretTravailType(leaveType) {
  return Boolean(leaveType) && leaveTypeNameMatches(leaveType.nom, 'Maladie');
}

/** §retour Betty du 13/09/2026 (point 4.1 v2a, chiffrage validé) : première tranche du calcul
 * IJ/carence — carence + IJ sécu approximative + maintien de salaire LÉGAL (L1226-1, pas de barème
 * conventionnel spécifique : une entreprise Syntec reste sur ce barème légal en v2a). Basée sur
 * employee.salaireBrutMensuel, un salaire de référence unique — pas la moyenne réelle des 3 derniers
 * mois avec primes/heures sup que retient la CPAM. Approximation assumée et TOUJOURS affichée comme
 * telle (voir openAttestationSalaireModal, app.js), jamais un montant garanti. Majoration IJ à 66,66%
 * pour 3 enfants à charge et gestion de la rechute (pas de nouvelle carence) volontairement hors
 * scope v2a : données non collectées par Nexus aujourd'hui. */

// ⚠️ INDICATIF — SMIC brut mensuel (35h), à vérifier/mettre à jour chaque année. Sert uniquement à
// approximer le plafond légal de l'IJ sécurité sociale (1,8 SMIC), même esprit que les barèmes
// kilométriques moto/cyclomoteur : valeur affichée comme estimation, jamais comme un montant CPAM
// garanti.
/** SMIC brut mensuel (35 h) par période, du plus récent au plus ancien. Le SMIC d'un arrêt est celui en vigueur à son début. Chaque ligne reprend une revalorisation officielle ;
 * 1 867,02 € au 01/06/2026 vérifié le 03/12/2026 (arrêté du 22 mai 2026, ministère du Travail). L'entreprise peut forcer une valeur dans Paramètres (settings.smicMensuelBrut). */
const SMIC_MENSUEL_BRUT_PAR_PERIODE = [
  { debut: '2026-06-01', mensuel: 1867.02 },
  { debut: '2026-01-01', mensuel: 1823.03 },
  { debut: '2024-11-01', mensuel: 1801.80 }
];

/** SMIC brut mensuel applicable à une date (aujourd'hui par défaut). */
function smicALaDate(dateISO) {
  const date = String(dateISO || toISODate(new Date()));
  const periode = SMIC_MENSUEL_BRUT_PAR_PERIODE.find(p => date >= p.debut);
  return (periode || SMIC_MENSUEL_BRUT_PAR_PERIODE[SMIC_MENSUEL_BRUT_PAR_PERIODE.length - 1]).mensuel;
}

/** SMIC saisi à la main par l'entreprise, ou null. L'ancienne valeur par défaut (1 823,03 €), enregistrée telle quelle avec les réglages avant la table datée, n'est pas un choix : elle est ignorée. */
function smicSaisiParLEntreprise(settings) {
  const v = Number(settings && settings.smicMensuelBrut);
  return Number.isFinite(v) && v > 0 && v !== 1823.03 ? v : null;
}

/** Plafond des IJ maladie en multiple du SMIC : 1,8 jusqu'au 31/03/2025, 1,4 pour les arrêts commencés à partir du 01/04/2025 (décret n° 2025-160 du 20/02/2025, art. R323-4 CSS). */
function coefficientPlafondIJ(dateDebutArret) {
  const date = String(dateDebutArret || toISODate(new Date()));
  return date >= '2025-04-01' ? 1.4 : 1.8;
}

const CARENCE_JOURS_MALADIE_ORDINAIRE = 3;
// Maintien de salaire par l'EMPLOYEUR (art. L1226-1, D1226-3) : en maladie ordinaire il ne démarre qu'au 8e jour d'absence
// (7 jours de carence), à ne pas confondre avec les 3 jours de carence des indemnités journalières de la Sécurité sociale
// ci-dessus. Aucune carence pour un accident du travail / une maladie professionnelle. Valeur proposée, réglable (une
// convention collective peut faire mieux) : Paramètres > Congés et absences, voir docs/regles-a-valider.md.
const CARENCE_MAINTIEN_EMPLOYEUR_MALADIE_JOURS = 7;
const TAUX_IJ_MALADIE_ORDINAIRE = 0.5;
const TAUX_IJ_ATMP_INITIAL = 0.6;
const TAUX_IJ_ATMP_APRES_28J = 0.8;
const SEUIL_JOURS_ATMP_TAUX_MAJORE = 28;

// ⚠️ INDICATIF — barème légal de maintien de salaire (mensualisation, art. L1226-1), à vérifier avant
// utilisation en production. `jours` s'applique aux DEUX périodes (plein traitement puis demi
// traitement) : ex. 1 à 5 ans d'ancienneté = 30 jours à 90% PUIS 30 jours à 66,66%, soit 60 jours de
// capacité totale sur 12 mois glissants. Une convention collective peut prévoir mieux (Syntec par
// exemple) : non implémenté ici en v2a, seul ce minimum légal est calculé.
const BAREME_MAINTIEN_SALAIRE_LEGAL = [
  { ancienneteMin: 1, jours: 30 },
  { ancienneteMin: 6, jours: 40 },
  { ancienneteMin: 11, jours: 50 },
  { ancienneteMin: 16, jours: 60 },
  { ancienneteMin: 21, jours: 70 },
  { ancienneteMin: 26, jours: 80 },
  { ancienneteMin: 31, jours: 90 }
];
const TAUX_MAINTIEN_PLEIN = 0.9;
const TAUX_MAINTIEN_DEMI = 0.6666;

function isArretSansCarence(typeArret) {
  return typeArret === 'accidentTravail' || typeArret === 'accidentTrajet' || typeArret === 'maladieProfessionnelle';
}

function calculerJoursCarenceArret(typeArret) {
  return isArretSansCarence(typeArret) ? 0 : CARENCE_JOURS_MALADIE_ORDINAIRE;
}

/** Carence du maintien de salaire employeur (≠ carence des IJ Sécurité sociale) : `carenceMaladie` vient du réglage
 * carenceMaintienMaladieJours ; une valeur absente ou invalide retombe sur 7, un 0 explicite est respecté. */
function calculerJoursCarenceMaintien(typeArret, carenceMaladie) {
  if (isArretSansCarence(typeArret)) return 0;
  const reglee = carenceMaladie === '' || carenceMaladie == null ? NaN : Number(carenceMaladie);
  return Number.isFinite(reglee) && reglee >= 0 ? Math.floor(reglee) : CARENCE_MAINTIEN_EMPLOYEUR_MALADIE_JOURS;
}

/** Salaire journalier de base approximatif — méthode CPAM (moyenne des 3 derniers mois / 91,25)
 * appliquée au seul salaireBrutMensuel disponible dans Nexus : ×3 puis /91,25 équivaut à une moyenne
 * stable sur 3 mois identiques, voir le commentaire d'en-tête sur cette approximation assumée. */
function calculerSalaireJournalierBase(salaireBrutMensuel) {
  if (!salaireBrutMensuel) return 0;
  return round2(salaireBrutMensuel * 3 / 91.25);
}

function calculerPlafondSJBIndicatif(dateDebutArret, smicMensuelBrut) {
  const smic = Number(smicMensuelBrut) > 0 ? Number(smicMensuelBrut) : smicALaDate(dateDebutArret);
  return round2(smic * coefficientPlafondIJ(dateDebutArret) * 3 / 91.25);
}

function calculerIJSecuEstimee(typeArret, salaireBrutMensuel, nbJoursIndemnisables, options) {
  if (nbJoursIndemnisables <= 0) return 0;
  const sjb = Math.min(calculerSalaireJournalierBase(salaireBrutMensuel), calculerPlafondSJBIndicatif(options && options.dateDebut, options && options.smicMensuelBrut));
  if (isArretSansCarence(typeArret)) {
    const joursInitiaux = Math.min(nbJoursIndemnisables, SEUIL_JOURS_ATMP_TAUX_MAJORE);
    const joursApres = Math.max(0, nbJoursIndemnisables - SEUIL_JOURS_ATMP_TAUX_MAJORE);
    return round2(joursInitiaux * sjb * TAUX_IJ_ATMP_INITIAL + joursApres * sjb * TAUX_IJ_ATMP_APRES_28J);
  }
  return round2(nbJoursIndemnisables * sjb * TAUX_IJ_MALADIE_ORDINAIRE);
}

function getBaremeMaintienPourAnciennete(ancienneteAnneesEntieres) {
  let retenu = null;
  BAREME_MAINTIEN_SALAIRE_LEGAL.forEach(palier => {
    if (ancienneteAnneesEntieres >= palier.ancienneteMin) retenu = palier;
  });
  return retenu;
}

/** Jours de maintien (avant répartition plein/demi) déjà consommés par CE salarié sur les 12 mois
 * glissants précédant le début de CET arrêt — même logique de cumul que le barème kilométrique
 * (getKilometrageDejaDeclareAnnee) : les arrêts plus anciens que 12 mois ne comptent plus, la demande
 * en cours d'édition (excludeRequestId) ne se compte jamais elle-même. */
function getJoursMaintienDejaConsommes12Mois(employeeId, dateDebutArret, allLeaveRequests, excludeRequestId, carenceMaladie) {
  const dateArretRef = parseISODateLocal(dateDebutArret);
  const debutFenetre = new Date(dateArretRef);
  debutFenetre.setFullYear(debutFenetre.getFullYear() - 1);
  let total = 0;
  (allLeaveRequests || []).forEach(req => {
    if (req.id === excludeRequestId) return;
    if (req.employeeId !== employeeId || !req.arretTravail || req.statut !== 'Validé') return;
    const debutReq = parseISODateLocal(req.dateDebut);
    if (debutReq < debutFenetre || debutReq >= dateArretRef) return;
    const finReq = parseISODateLocal(req.dateFin);
    const nbJoursCalendaires = Math.round((finReq - debutReq) / 86400000) + 1;
    // Jours effectivement MAINTENUS par l'employeur : la carence employeur (pas celle des IJ) s'applique.
    const carence = calculerJoursCarenceMaintien(req.arretTravail.typeArret, carenceMaladie);
    total += Math.max(0, nbJoursCalendaires - carence);
  });
  return total;
}

function calculerMaintienSalaireEstime(ancienneteAnneesEntieres, joursIndemnisables, joursDejaConsommes, salaireBrutMensuel) {
  const bareme = getBaremeMaintienPourAnciennete(ancienneteAnneesEntieres);
  if (!bareme) {
    return { ancienneteInsuffisante: true, joursPlein: 0, joursDemi: 0, joursNonCouverts: joursIndemnisables, montant: 0 };
  }
  const capaciteTotale = bareme.jours * 2;
  const pleinRestant = Math.max(0, bareme.jours - joursDejaConsommes);
  const totalRestant = Math.max(0, capaciteTotale - joursDejaConsommes);

  const joursPlein = Math.min(joursIndemnisables, pleinRestant);
  const resteApresPlein = joursIndemnisables - joursPlein;
  const demiRestant = Math.max(0, totalRestant - pleinRestant);
  const joursDemi = Math.min(resteApresPlein, demiRestant);
  const joursNonCouverts = joursIndemnisables - joursPlein - joursDemi;

  const salaireJournalierBrutApprox = round2(salaireBrutMensuel * 12 / 365);
  const montant = round2(joursPlein * salaireJournalierBrutApprox * TAUX_MAINTIEN_PLEIN + joursDemi * salaireJournalierBrutApprox * TAUX_MAINTIEN_DEMI);

  return { ancienneteInsuffisante: false, joursPlein, joursDemi, joursNonCouverts, montant };
}

/** Orchestrateur v2a : renseigné uniquement si un salaire de référence existe (sinon impossible à
 * estimer, voir openAttestationSalaireModal qui gère déjà ce cas honnêtement pour l'affichage du
 * salaire seul). Ne modifie JAMAIS la demande elle-même — recalculé à chaque affichage, comme le
 * recalcul kilométrique, pour ne jamais servir un montant figé si le barème ou le salaire changent. */
function calculerEstimationIndemnitesArret(request, employee, allLeaveRequests, options) {
  const arret = request && request.arretTravail;
  if (!arret || !employee || !employee.salaireBrutMensuel) return null;
  const debut = parseISODateLocal(request.dateDebut);
  const fin = parseISODateLocal(request.dateFin);
  const nbJoursCalendaires = Math.round((fin - debut) / 86400000) + 1;
  const joursCarence = calculerJoursCarenceArret(arret.typeArret);
  const joursIndemnisables = Math.max(0, nbJoursCalendaires - joursCarence);
  const optionsIJ = { dateDebut: request.dateDebut, smicMensuelBrut: options && options.smicMensuelBrut };
  const ijSecuEstimee = calculerIJSecuEstimee(arret.typeArret, employee.salaireBrutMensuel, joursIndemnisables, optionsIJ);
  const carenceMaladie = options && options.carenceMaintienMaladie;
  const joursCarenceMaintien = calculerJoursCarenceMaintien(arret.typeArret, carenceMaladie);
  const joursMaintien = Math.max(0, nbJoursCalendaires - joursCarenceMaintien);
  const ancienneteAnneesEntieres = Math.floor(calculateAncienneteYears(employee, request.dateDebut));
  const joursDejaConsommes = getJoursMaintienDejaConsommes12Mois(employee.id, request.dateDebut, allLeaveRequests, request.id, carenceMaladie);
  const maintien = calculerMaintienSalaireEstime(ancienneteAnneesEntieres, joursMaintien, joursDejaConsommes, employee.salaireBrutMensuel);
  // Le complément employeur compare le maintien et l'IJ sur LES MÊMES jours (ceux que l'employeur maintient), pas sur tous
  // les jours indemnisés par la Sécurité sociale.
  const ijSurJoursMaintenus = calculerIJSecuEstimee(arret.typeArret, employee.salaireBrutMensuel, Math.min(joursMaintien, joursIndemnisables), optionsIJ);
  const complementEmployeurEstime = Math.max(0, round2(maintien.montant - ijSurJoursMaintenus));
  return {
    nbJoursCalendaires, joursCarence, joursIndemnisables, ijSecuEstimee,
    joursCarenceMaintien, joursMaintien,
    ancienneteAnneesEntieres, maintien, complementEmployeurEstime
  };
}

/** §correctif retour QA du 27/08/2026 (point 2.4) : leaveType.proratisationTempsPartiel n'existait
 * pas avant ce correctif — un type déjà en base (donc sans ce champ) retombe ici sur une inférence
 * par nom (même technique que deduireRTT/deduireCP au-dessus) plutôt qu'une migration d'écriture :
 * "Congés payés"/"RTT" retrouvent la règle confirmée par l'expert-comptable même sur une entreprise
 * dont les types n'ont jamais été resauvegardés depuis ce correctif ; tout AUTRE type (y compris un
 * type nommé "RTT" ou "Congés payés" par coïncidence après avoir explicitement choisi un autre
 * réglage) respecte la valeur explicitement enregistrée dès qu'elle existe. */
function resolveProratisationTempsPartiel(leaveType) {
  if (leaveType.proratisationTempsPartiel) return leaveType.proratisationTempsPartiel;
  if (leaveTypeNameMatches(leaveType.nom, 'Congés payés')) return 'aucune';
  if (leaveTypeNameMatches(leaveType.nom, 'RTT')) return 'exclu';
  return 'proportionnelle';
}

function getLeaveTypeIdsByName(leaveTypes, nom) {
  return leaveTypes.filter(t => leaveTypeNameMatches(t.nom, nom)).map(t => t.id);
}

/** Solde d'un salarié pour un type de congé : acquis, pris, en attente, disponible.
 * `employee.compteurs` (§ MODIFIER_COMPTEURS) porte un ajustement manuel optionnel par type de
 * congé (jours en plus ou en moins du calcul automatique — ex. reliquat repris d'un ancien SIRH,
 * correction d'erreur) : voir DB.ajusterCompteurConge(). Champ présent dans le schéma depuis le
 * début mais jamais lu avant ce câblage.
 *
 * Sprint SIRH premium §1 ("comptabilisé dans les congés") : `deduireRTT`/`deduireCP` existent sur
 * chaque type depuis le tout début (case à cocher "Déduire du compteur RTT/CP" déjà visible dans le
 * formulaire de type) mais n'étaient jamais lus nulle part — un type marqué ainsi (typiquement une
 * "autre absence" comme un congé sans solde ponctuel) vient maintenant EN PLUS s'imputer sur le
 * compteur RTT et/ou congés payés du salarié quand on calcule LE SOLDE DE CE COMPTEUR-LÀ. Identifié
 * par NOM de type ("RTT"/"Congés payés"), pas par id, pour rester robuste si l'entreprise recrée ses
 * types. Sans danger pour les entreprises existantes : ces cases étant restées sans effet jusqu'ici,
 * aucune n'a pu être cochée avec une attente réelle — tout type où elles restent décochées (le cas
 * par défaut) voit son calcul strictement inchangé.
 *
 * `allLeaveTypes` est optionnel : un appelant qui itère déjà sur DB.getLeaveTypes() (ex.
 * getPaieAnomalies, renderEmployeeBalances) doit le passer pour éviter de re-fetch/re-trier la
 * liste complète à CHAQUE appel — sinon on retombe sur DB.getLeaveTypes() comme avant. Doit rester
 * la liste COMPLÈTE (pas une liste déjà filtrée par actif/visibleSalarie) : un type "autre absence"
 * désactivé depuis doit quand même compter dans l'historique du solde.
 *
 * `refDate` est optionnel (défaut : aujourd'hui, comportement inchangé pour les écrans de solde
 * "en direct"). getPaieAnomalies doit impérativement passer la fin du mois qu'on prépare, sinon le
 * solde évalué est toujours celui d'AUJOURD'HUI — préparer la paie de mars en juillet vérifierait
 * alors le solde de juillet, pas celui de mars. */
function getLeaveBalance(employee, leaveType, allRequests, allLeaveTypes, refDate, categoriesSalarie, options) {
  const types = allLeaveTypes || DB.getLeaveTypes();

  // §3 sprint amélioration : un salarié inéligible (règles non satisfaites) n'a simplement rien
  // acquis sur ce type — pas d'erreur, pas de blocage ailleurs, juste un solde à 0/0/0.
  if (!isLeaveTypeEligibleForEmployee(employee, leaveType, categoriesSalarie || DB.getSettings().categoriesSalarie)) {
    return { acquis: 0, pris: 0, enAttente: 0, disponible: 0, ajustement: 0 };
  }

  const ajustement = (employee.compteurs && employee.compteurs[leaveType.id]) || 0;

  // Compteur partagé (§3) : tout type qui référence CELUI-CI par compteurPartageAvecId vient EN
  // PLUS s'imputer sur son solde — remplace l'ancien rapprochement par nom (deduireRTT/deduireCP),
  // gardé en lecture pour les types jamais migrés vers le nouveau champ (compatibilité, voir
  // makeEmptyLeaveType). Un type qui a lui-même déjà compteurPartageAvecId renseigné n'utilise plus
  // l'ancien mécanisme par nom, même si ses cases deduireRTT/deduireCP restent cochées en base.
  const typeIds = new Set([leaveType.id]);
  const typesPartageantVersMoi = types.filter(t => t.id !== leaveType.id && t.compteurPartageAvecId === leaveType.id);
  if (typesPartageantVersMoi.length) {
    typesPartageantVersMoi.forEach(t => typeIds.add(t.id));
  } else {
    const deducteurField = leaveTypeNameMatches(leaveType.nom, 'RTT') ? 'deduireRTT' : leaveTypeNameMatches(leaveType.nom, 'Congés payés') ? 'deduireCP' : null;
    if (deducteurField) {
      types.filter(t => t.id !== leaveType.id && !t.compteurPartageAvecId && t[deducteurField]).forEach(t => typeIds.add(t.id));
    }
  }

  // D17 (audit fiabilité du 19/08/2026) : une demande à cheval sur une clôture de compteur (ex. 28
  // mai → 4 juin, clôture au 31 mai) doit être répartie sur les deux périodes qu'elle traverse —
  // l'ancienne version classait la demande ENTIÈRE dans la période de sa date de début (isInPeriod
  // ne regardait que dateDebut) et créditait tout son nbJours là, faussant les deux soldes. Même
  // principe de découpe que countRequestDaysInMonth (déjà correct, utilisé par l'export paie).
  const overlapsPeriod = (r, start, end) => {
    if (!r.dateDebut || !r.dateFin) return false;
    if (start && r.dateFin < toISODate(start)) return false;
    if (end && r.dateDebut > toISODate(end)) return false;
    return true;
  };

  const settings = DB.getSettings();
  const daysInPeriod = (r, start, end) => {
    const reqStart = parseISODateLocal(r.dateDebut);
    const reqEnd = parseISODateLocal(r.dateFin);
    const fullyWithinPeriod = (!start || reqStart >= start) && (!end || reqEnd <= end);
    // Pas de découpe nécessaire : la valeur déjà calculée à la création de la demande reste la
    // bonne réponse, pas de recalcul qui pourrait dériver si les jours fériés/fermetures ont changé
    // depuis (et c'est le cas systématique quand start/end sont null : comportement strictement
    // inchangé pour une entreprise sans dateClotureCompteur).
    if (fullyWithinPeriod) return r.nbJours;
    const clippedStart = start && reqStart < start ? start : reqStart;
    const clippedEnd = end && reqEnd > end ? end : reqEnd;
    if (clippedStart > clippedEnd) return 0;
    // demiJournee non applicable ici : une demande à cheval sur une découpe est nécessairement
    // multi-jours (une demi-journée est toujours mono-jour, donc toujours "fullyWithinPeriod" si
    // elle chevauche du tout — voir ci-dessus).
    // §7.9 : le type réel de la demande r (pas forcément leaveType — cf. compteurPartageAvecId
    // ci-dessus, une demande d'un AUTRE type peut s'imputer sur ce compteur) fixe l'unité.
    const reqType = types.find(t => t.id === r.typeId) || leaveType;
    return computeWorkingDays(toISODate(clippedStart), toISODate(clippedEnd), false, employee, settings, reqType.uniteDecompte);
  };

  const requestsFor = (start, end) => allRequests.filter(r =>
    r.employeeId === employee.id && typeIds.has(r.typeId) && r.statut !== 'Refusé' && r.statut !== 'Annulé' && overlapsPeriod(r, start, end)
  );

  // §"Simulateur convention collective" (roadmap différenciation #9, 01/09/2026) : déjà intégré au
  // total via calculateAcquisition (voir ce commentaire), mais exposé ICI séparément uniquement pour
  // que l'UI puisse expliquer d'où vient un total qui ne correspondrait pas au calcul "standard"
  // attendu par RH — jamais utilisé dans un calcul, purement informatif.
  const conventionCollectiveBonus = getConventionCollectiveCongesAncienneteBonus(employee, leaveType, refDate);

  // Demandes 16 et 24 (revue du 09/12/2026) : sous-compteurs par année, uniquement sur les types qui l'ont demandé (case dédiée), jamais par défaut.
  if (leaveType.sousCompteursAnnuels && !leaveType.dateClotureCompteur && !leaveType.illimite && leaveType.acquisition !== 'Illimitée') {
    const ref = toRefDate(refDate);
    const refYear = ref.getFullYear();
    const hireYear = employee.dateEmbauche ? Number(String(employee.dateEmbauche).slice(0, 4)) : refYear;
    const premiere = Math.max(hireYear, refYear - 3);
    const mmjj = /^\d{2}-\d{2}$/.test(leaveType.utilisableJusquauMMJJ || '') ? leaveType.utilisableJusquauMMJJ.split('-').map(Number) : null;
    const finFenetre = (annee) => (mmjj ? new Date(annee + 1, mmjj[0] - 1, mmjj[1]) : new Date(annee, 11, 31));
    const jourRef = new Date(ref.getFullYear(), ref.getMonth(), ref.getDate());
    const pots = [];
    for (let annee = premiere; annee <= refYear; annee++) {
      const debutAn = new Date(annee, 0, 1);
      const finAn = new Date(annee, 11, 31);
      const acquisAnnee = calculateAcquisition(employee, leaveType, annee === refYear ? ref : finAn, { periodStart: debutAn, periodEnd: finAn }, allRequests, types);
      pots.push({ annee, acquis: acquisAnnee, pris: 0, enAttente: 0, debut: debutAn, fin: finFenetre(annee) });
    }
    const demandes = requestsFor(new Date(premiere, 0, 1), new Date(refYear, 11, 31)).slice().sort((a, b) => String(a.dateDebut).localeCompare(String(b.dateDebut)));
    demandes.forEach(r => {
      const rubrique = r.statut === 'Validé' ? 'pris' : 'enAttente';
      const debutDemande = parseISODateLocal(r.dateDebut);
      let reste = Number(r.nbJours) || 0;
      const eligibles = pots.filter(p => p.debut <= debutDemande && debutDemande <= p.fin);
      for (const p of eligibles) {
        if (reste <= 0) break;
        const libre = round2(p.acquis - p.pris - p.enAttente);
        if (libre <= 0) continue;
        const part = Math.min(libre, reste);
        p[rubrique] = round2(p[rubrique] + part);
        reste = round2(reste - part);
      }
      if (reste > 0) {
        // Plus rien de libre : l'excédent (solde négatif) est imputé à l'année la plus récente utilisable, à défaut à l'année de la demande.
        const cible = eligibles[eligibles.length - 1] || (debutDemande < pots[0].debut ? pots[0] : pots[pots.length - 1]);
        cible[rubrique] = round2(cible[rubrique] + reste);
      }
    });
    const parAnnee = pots.map(p => ({
      annee: p.annee, acquis: p.acquis, pris: p.pris, enAttente: p.enAttente,
      restant: round2(p.acquis - p.pris - p.enAttente),
      utilisableDu: toISODate(p.debut), utilisableJusqu: toISODate(p.fin),
      ouvert: p.fin >= jourRef
    }));
    const ouverts = parAnnee.filter(p => p.ouvert);
    const acquisTotal = round2(ouverts.reduce((t, p) => t + p.acquis, 0));
    const prisTotal = round2(ouverts.reduce((t, p) => t + p.pris, 0));
    const attenteTotal = round2(ouverts.reduce((t, p) => t + p.enAttente, 0));
    // À prendre avant échéance : le restant d'une année PRÉCÉDENTE encore utilisable (celui de l'année en cours n'a rien d'urgent).
    const aPerdre = ouverts.filter(p => p.annee < refYear && p.restant > 0).sort((a, b) => a.utilisableJusqu.localeCompare(b.utilisableJusqu))[0];
    return {
      acquis: acquisTotal, pris: prisTotal, enAttente: attenteTotal,
      disponible: round2(acquisTotal - prisTotal - attenteTotal + ajustement),
      ajustement, conventionCollectiveBonus, parAnnee,
      expiration: aPerdre ? { date: aPerdre.utilisableJusqu, jours: aPerdre.restant, motif: 'fenetre' } : null
    };
  }

  // §5 sprint amélioration : sans dateClotureCompteur, comportement strictement inchangé (une seule
  // période continue depuis l'embauche, comme avant ce champ).
  if (!leaveType.dateClotureCompteur) {
    const acquis = calculateAcquisition(employee, leaveType, refDate, undefined, allRequests, types);
    // §tour du 09/10/2026 : calculateAcquisition ne couvre que l'ANNÉE CIVILE de refDate — les jours
    // pris/en attente doivent se borner à la même année, sinon 3 jours pris en 2026 amputaient le solde
    // 2027 dès le 1er janvier (et créaient de fausses anomalies de compteur négatif en paie).
    const refYear = toRefDate(refDate).getFullYear();
    const anneeDebut = new Date(refYear, 0, 1);
    const anneeFin = new Date(refYear, 11, 31);
    const requests = requestsFor(anneeDebut, anneeFin);
    const pris = requests.filter(r => r.statut === 'Validé').reduce((sum, r) => sum + daysInPeriod(r, anneeDebut, anneeFin), 0);
    const enAttente = requests.filter(r => r.statut !== 'Validé').reduce((sum, r) => sum + daysInPeriod(r, anneeDebut, anneeFin), 0);
    const disponible = acquis === Infinity ? Infinity : round2(acquis - pris - enAttente + ajustement);
    return { acquis, pris, enAttente, disponible, ajustement, conventionCollectiveBonus };
  }

  // §correctif retour QA du 27/08/2026 (point 1, "les compteurs affichent 5 jours à quelqu'un qui en
  // a 30") : le droit du travail français distingue TOUJOURS deux compteurs vivants en même temps —
  // ce qui a été acquis sur la période CLOSE (immédiatement consommable) et ce qui s'acquiert sur la
  // période EN COURS (jamais consommable avant sa propre clôture). L'ancien code ne calculait que la
  // période contenant refDate et la traitait comme "le solde" : au passage d'une clôture, tout ce qui
  // avait été acquis avant disparaissait purement et simplement (report à 'aucun' par défaut).
  //
  // Le mécanisme report/reportPerdu/fractionnement (plafond, échéance, jours de fractionnement)
  // existait déjà, correct dans son fonctionnement mais branché au mauvais endroit : entre "en cours"
  // et "précédente". Ce lien-là doit être un report INTÉGRAL et INCONDITIONNEL (c'est la règle légale
  // elle-même, pas une exception à activer) — jamais plafonné, jamais expirable. Le mécanisme est
  // donc décalé d'un cran vers l'arrière : il relie désormais "précédente" (devenue LA période
  // disponible) à "encore avant" (previous2), exactement la même mécanique qu'avant ce correctif.
  const current = getCompteurPeriodBounds(leaveType.dateClotureCompteur, refDate);
  const previous = getCompteurPeriodBounds(leaveType.dateClotureCompteur, addDays(current.periodStart, -1));
  const previous2 = getCompteurPeriodBounds(leaveType.dateClotureCompteur, addDays(previous.periodStart, -1));

  // ---- Période EN COURS D'ACQUISITION (current) : purement informatif, jamais consommable avant sa
  //      propre clôture — jamais mélangé au solde disponible ci-dessous. ----
  const acquisEnCours = calculateAcquisition(employee, leaveType, refDate, current, allRequests, types);

  // ---- Report dans `previous` depuis `previous2` — même mécanique qu'avant ce correctif (plafond,
  //      échéance, fractionnement), simplement un cran plus loin dans le temps. ----
  let report = 0;
  if (leaveType.reportCompteur !== 'aucun') {
    const acquisPrecedent2 = calculateAcquisition(employee, leaveType, previous2.periodEnd, previous2, allRequests, types);
    const requestsPrecedent2 = requestsFor(previous2.periodStart, previous2.periodEnd);
    const prisPrecedent2 = requestsPrecedent2.reduce((sum, r) => sum + daysInPeriod(r, previous2.periodStart, previous2.periodEnd), 0);
    const soldeResiduel2 = Math.max(0, round2(acquisPrecedent2 - prisPrecedent2));
    report = leaveType.reportCompteur === 'limite' ? Math.min(soldeResiduel2, Number(leaveType.reportLimiteJours) || 0) : soldeResiduel2;
  }

  const requestsPrevious = requestsFor(previous.periodStart, previous.periodEnd);

  // §correctif audit du 23/08/2026 (§7.15), décalé d'un cran comme le report ci-dessus : le reliquat
  // reporté DANS `previous` doit être consommé avant l'échéance DANS `previous`, sous peine d'être perdu.
  let reportPerdu = 0;
  if (report > 0 && leaveType.dateLimiteReportMMJJ) {
    const echeance = resolveDeadlineInPeriod(leaveType.dateLimiteReportMMJJ, previous.periodStart, previous.periodEnd);
    const ref = toRefDate(refDate);
    if (ref > echeance) {
      const prisAvantEcheance = requestsPrevious.filter(r => r.statut === 'Validé')
        .reduce((sum, r) => sum + daysInPeriod(r, previous.periodStart, echeance), 0);
      reportPerdu = Math.max(0, round2(report - prisAvantEcheance));
    }
  }

  // §correctif audit du 23/08/2026 (§7.17), décalé d'un cran comme le report ci-dessus : jours de
  // fractionnement calculés sur `previous2` (la période qui vient de se clore avant `previous`),
  // crédités sur `previous` (désormais la période disponible).
  let fractionnement = 0;
  if (leaveType.fractionnementActif) {
    const joursHorsFenetre = requestsFor(previous2.periodStart, previous2.periodEnd)
      .filter(r => r.statut === 'Validé')
      .reduce((sum, r) => sum + countJoursHorsFenetreFractionnement(r, employee, settings, leaveType.uniteDecompte), 0);
    fractionnement = joursHorsFenetre >= 6 ? 2 : joursHorsFenetre >= 3 ? 1 : 0;
  }

  // ---- Période DISPONIBLE (previous) : ce qui reste réellement consommable maintenant. La
  //      consommation couvre TOUTE la fenêtre [previous.periodStart, current.periodEnd] — l'année où
  //      le solde a été acquis ET l'année suivante, celle où il est normalement pris — jamais
  //      seulement le calendrier de `previous` lui-même. ----
  const acquisPreviousBrut = calculateAcquisition(employee, leaveType, previous.periodEnd, previous, allRequests, types);
  const acquis = acquisPreviousBrut === Infinity ? Infinity : round2(acquisPreviousBrut + report - reportPerdu + fractionnement);
  const requestsDisponible = requestsFor(previous.periodStart, current.periodEnd);
  const pris = requestsDisponible.filter(r => r.statut === 'Validé').reduce((sum, r) => sum + daysInPeriod(r, previous.periodStart, current.periodEnd), 0);
  const enAttente = requestsDisponible.filter(r => r.statut !== 'Validé').reduce((sum, r) => sum + daysInPeriod(r, previous.periodStart, current.periodEnd), 0);
  // Audit du 26/11/2026 : un jour pris pendant la période close (previous) a d'abord consommé le droit de la période d'avant (previous2),
  // dont la fenêtre de consommation court jusqu'à la fin de previous ; le compter une seconde fois contre le droit de previous l'imputait deux fois
  // (surtout avec un report « aucun »). Correctif : le reliquat de previous2 non reporté absorbe d'abord les jours pris dans previous (premier entré, premier sorti).
  // Désactivé par défaut (settings.soldeCongesSansDoubleDecompte) tant que l'expert-comptable n'a pas validé le comparatif des soldes.
  const sansDoubleDecompte = options && options.sansDoubleDecompte !== undefined ? !!options.sansDoubleDecompte : !!settings.soldeCongesSansDoubleDecompte;
  let creditDoubleDecompte = 0;
  let prisRetenu = pris;
  let enAttenteRetenu = enAttente;
  if (sansDoubleDecompte && acquis !== Infinity) {
    const acquisPrecedent2Fifo = calculateAcquisition(employee, leaveType, previous2.periodEnd, previous2, allRequests, types);
    const prisPrecedent2Fifo = requestsFor(previous2.periodStart, previous2.periodEnd).reduce((sum, r) => sum + daysInPeriod(r, previous2.periodStart, previous2.periodEnd), 0);
    const residuel2 = Math.max(0, round2(acquisPrecedent2Fifo - prisPrecedent2Fifo));
    creditDoubleDecompte = Math.max(0, round2(residuel2 - report));
    if (creditDoubleDecompte > 0) {
      const dansPrevious = requestsFor(previous.periodStart, previous.periodEnd);
      const prisDansPrevious = dansPrevious.filter(r => r.statut === 'Validé').reduce((sum, r) => sum + daysInPeriod(r, previous.periodStart, previous.periodEnd), 0);
      const enAttenteDansPrevious = dansPrevious.filter(r => r.statut !== 'Validé').reduce((sum, r) => sum + daysInPeriod(r, previous.periodStart, previous.periodEnd), 0);
      const imputeValide = Math.min(creditDoubleDecompte, prisDansPrevious);
      const imputeAttente = Math.min(creditDoubleDecompte - imputeValide, enAttenteDansPrevious);
      prisRetenu = round2(pris - imputeValide);
      enAttenteRetenu = round2(enAttente - imputeAttente);
    }
  }
  const disponible = acquis === Infinity ? Infinity : round2(acquis - prisRetenu - enAttenteRetenu + ajustement);

  // Brief du 12/10/2026 (C3) : à la clôture du compteur en cours, le solde disponible sort de la fenêtre de
  // consommation — perdu en totalité (report « aucun ») ou pour l'excédent d'un report plafonné. `expiration`
  // dit QUAND et COMBIEN, avant la perte (reportPerdu, lui, ne parle que d'une échéance déjà dépassée).
  // Note : l'échéance de report (dateLimiteReportMMJJ) tombe dans la période déjà close, jamais à venir.
  let perteALaCloture = 0;
  if (disponible !== Infinity && disponible > 0) {
    if (leaveType.reportCompteur === 'aucun') perteALaCloture = disponible;
    else if (leaveType.reportCompteur === 'limite') perteALaCloture = Math.max(0, round2(disponible - (Number(leaveType.reportLimiteJours) || 0)));
  }
  const expiration = perteALaCloture > 0 ? { date: toISODate(current.periodEnd), jours: perteALaCloture, motif: 'cloture' } : null;

  return {
    acquis, pris: prisRetenu, enAttente: enAttenteRetenu, disponible, ajustement, report, reportPerdu, fractionnement, conventionCollectiveBonus, expiration, creditDoubleDecompte,
    periodeDisponible: { debut: toISODate(previous.periodStart), fin: toISODate(previous.periodEnd) },
    enCoursAcquisition: {
      acquis: acquisEnCours,
      periode: { debut: toISODate(current.periodStart), fin: toISODate(current.periodEnd) }
    }
  };
}

/** Audit du 26/11/2026 : comparatif des soldes de congés AVANT / APRÈS la correction du double décompte, salarié par salarié et type par type
 * (types à clôture de compteur seulement : les autres ne sont pas concernés). À faire valider par l'expert-comptable avant d'activer le réglage. */
function comparerSoldesDoubleDecompte(employees, leaveTypes, allRequests, allLeaveTypes, refDate) {
  const types = (allLeaveTypes || leaveTypes).filter(t => t.categorie === 'conge' && t.dateClotureCompteur);
  const lignes = [];
  employees.forEach(e => {
    const demandes = allRequests.filter(r => r.employeeId === e.id);
    types.forEach(t => {
      const avant = getLeaveBalance(e, t, demandes, allLeaveTypes || leaveTypes, refDate, undefined, { sansDoubleDecompte: false });
      const apres = getLeaveBalance(e, t, demandes, allLeaveTypes || leaveTypes, refDate, undefined, { sansDoubleDecompte: true });
      if (avant.acquis === 0 && avant.pris === 0 && avant.enAttente === 0 && !avant.ajustement) return;
      lignes.push({
        employee: e, leaveType: t,
        acquis: avant.acquis,
        prisAvant: avant.pris, enAttenteAvant: avant.enAttente, disponibleAvant: avant.disponible,
        prisApres: apres.pris, enAttenteApres: apres.enAttente, disponibleApres: apres.disponible,
        ecart: avant.disponible === Infinity ? 0 : round2(apres.disponible - avant.disponible),
        creditDoubleDecompte: apres.creditDoubleDecompte || 0
      });
    });
  });
  return lignes;
}

/** Jours d'une demande VALIDÉE qui tombent hors de la fenêtre légale du 1er mai au 31 octobre de
 * l'année de sa date de début — §7.17. Reconstruit via computeWorkingDays sur les sous-segments
 * avant le 1er mai / après le 31 octobre plutôt que de proratiser r.nbJours (qui ne dit rien de
 * QUELS jours précis sont concernés). */
function countJoursHorsFenetreFractionnement(request, employee, settings, unite) {
  const year = Number(request.dateDebut.slice(0, 4));
  const mai1 = `${year}-05-01`;
  const oct31 = `${year}-10-31`;
  let total = 0;
  if (request.dateDebut < mai1) {
    const finAvant = request.dateFin < mai1 ? request.dateFin : toISODate(addDays(parseISODateLocal(mai1), -1));
    total += computeWorkingDays(request.dateDebut, finAvant, false, employee, settings, unite);
  }
  if (request.dateFin > oct31) {
    const debutApres = request.dateDebut > oct31 ? request.dateDebut : toISODate(addDays(parseISODateLocal(oct31), 1));
    total += computeWorkingDays(debutApres, request.dateFin, false, employee, settings, unite);
  }
  return total;
}

/** Date d'échéance MM-JJ (ex. '03-31') résolue dans [periodStart, periodEnd] — §7.15. Prend
 * l'année de periodStart ; bascule à l'année suivante si ça tomberait avant periodStart (période
 * traversant le nouvel an civil, ex. période 01/06→31/05 avec échéance en mars). */
function resolveDeadlineInPeriod(mmjj, periodStart, periodEnd) {
  const [month, day] = mmjj.split('-').map(Number);
  let deadline = new Date(periodStart.getFullYear(), month - 1, day);
  if (deadline < periodStart) deadline = new Date(periodStart.getFullYear() + 1, month - 1, day);
  return deadline > periodEnd ? periodEnd : deadline;
}

// §correctif audit du 23/08/2026 (§7.20) : indemnité compensatrice de congés payés au départ —
// "au solde de tout compte, les jours acquis non pris se paient. Rien ne calcule ce montant ni ne
// le signale au moment où l'on renseigne une date de départ." ESTIMATION, pas un calcul légal figé
// (comme calculateAcquisition plus haut) : la vraie règle française retient le plus favorable entre
// le maintien de salaire (ce qu'on approxime ici) et la règle du dixième (nécessite l'historique
// complet des rémunérations sur la période de référence, hors périmètre ici) — à valider par
// l'expert-comptable du client avant tout virement réel, exactement comme les autres valeurs
// supplétives de ce fichier. Diviseur 26 pour un type en jours ouvrables, 22 en jours ouvrés —
// équivalences usuelles (mois moyen), pas une valeur légale unique.
function calculateIndemniteCompensatrice(employee, refDate) {
  if (!employee.salaireBrutMensuel) return { montant: 0, joursRestants: 0 };
  const types = DB.getLeaveTypes().filter(t => t.categorie === 'conge' && t.paye && t.actif);
  const requests = DB.getLeaveRequests();
  const allTypes = DB.getLeaveTypes();
  let joursRestants = 0;
  let montant = 0;
  types.forEach(t => {
    const balance = getLeaveBalance(employee, t, requests, allTypes, refDate);
    if (balance.disponible === Infinity) return;
    // Au départ, tout jour acquis et non pris est dû, y compris ceux acquis sur la période EN COURS (depuis la dernière
    // clôture) : `disponible` ne couvre que la période close. Sans eux, un départ au 31/12 payait 30 jours au lieu de ~47,5
    // (revue du 13/10/2026 ; règle à faire confirmer par l'expert-comptable, voir docs/regles-a-valider.md).
    const dus = round2(balance.disponible + (balance.enCoursAcquisition ? balance.enCoursAcquisition.acquis : 0));
    if (dus <= 0) return;
    const diviseur = t.uniteDecompte === 'ouvrables' ? 26 : 22;
    joursRestants = round2(joursRestants + dus);
    montant = round2(montant + dus * (employee.salaireBrutMensuel / diviseur));
  });
  return { montant, joursRestants };
}

// §"Radar Trésorerie RH" (roadmap différenciation #4, 01/09/2026) : "projection de l'impact d'une
// embauche, d'un départ [...] sur la trésorerie à 30/60/90 jours". Volontairement PAS d'effet des
// congés payés ordinaires : dans le modèle standard français, le salaire mensuel est le même que le
// salarié soit présent ou en congé payé — un congé ordinaire n'a donc aucun impact réel sur la
// trésorerie (contrairement à ce que le libellé initial de l'idée pouvait suggérer). Les deux
// évènements qui ONT un impact de trésorerie réel et déjà calculable avec les données de Nexus :
//   - une embauche à venir (dateEmbauche future) : + salaireBrutMensuel à partir de cette date.
//   - un départ à venir (dateDepart future) : - salaireBrutMensuel à partir de cette date, PLUS une
//     sortie de trésorerie PONCTUELLE (l'indemnité compensatrice de congés payés non pris, déjà
//     calculée par calculateIndemniteCompensatrice ci-dessus — jamais réimplémentée séparément).
// ESTIMATION INDICATIVE (hors charges patronales, primes, variables de paie, avenants de salaire à
// venir) — un vrai pilotage de trésorerie reste la responsabilité de votre expert-comptable.
const RADAR_TRESORERIE_HORIZONS_JOURS = [30, 60, 90];

function getRadarTresorerieRH(employees, refDate) {
  const ref = toRefDate(refDate);
  const todayStr = toISODate(ref);
  // Coût actuel : salariés réellement EN POSTE aujourd'hui (déjà embauchés, pas encore partis) — pas
  // simplement statut === 'Actif', qui resterait vrai pour un salarié pré-créé avant sa date
  // d'embauche réelle (limite connue ailleurs dans l'app, hors périmètre ici).
  const enPosteAujourdhui = getEffectifEnPoste(employees, ref);
  const coutMensuelActuel = getMasseSalarialeEnPoste(employees, ref);

  const horizons = RADAR_TRESORERIE_HORIZONS_JOURS.map(jours => {
    const dateLimite = toISODate(addDays(ref, jours));
    const evenements = [];

    employees.filter(e => e.dateEmbauche && e.dateEmbauche > todayStr && e.dateEmbauche <= dateLimite).forEach(e => {
      evenements.push({ type: 'embauche', employeeId: e.id, employee: `${e.prenom} ${e.nom}`, date: e.dateEmbauche, impactMensuel: round2(e.salaireBrutMensuel || 0) });
    });

    employees.filter(e => e.dateDepart && e.dateDepart > todayStr && e.dateDepart <= dateLimite).forEach(e => {
      evenements.push({ type: 'depart', employeeId: e.id, employee: `${e.prenom} ${e.nom}`, date: e.dateDepart, impactMensuel: round2(-(e.salaireBrutMensuel || 0)) });
      const { montant } = calculateIndemniteCompensatrice(e, e.dateDepart);
      if (montant > 0) evenements.push({ type: 'indemnite_compensatrice', employeeId: e.id, employee: `${e.prenom} ${e.nom}`, date: e.dateDepart, montantUnique: montant });
    });

    // §correctif audit du 31/08/2026 : un départ dont dateDepart est EXACTEMENT aujourd'hui n'entrait
    // dans aucun des deux filtres du fichier (déjà exclu de coutMensuelActuel via enPosteAujourdhui,
    // qui exige dateDepart STRICTEMENT après aujourd'hui pour compter comme présent — et exclu ici
    // par ce même `>` strict) : sa sortie de trésorerie ponctuelle (indemnité compensatrice de congés
    // payés non pris) n'apparaissait donc jamais dans le radar, pas même le jour où elle survient. Pas
    // d'impactMensuel ici (déjà pleinement reflété par l'exclusion dans coutMensuelActuel, l'ajouter
    // ici doublerait la baisse) — seule l'indemnité, elle jamais comptée ailleurs, doit apparaître.
    employees.filter(e => e.dateDepart === todayStr).forEach(e => {
      const { montant } = calculateIndemniteCompensatrice(e, e.dateDepart);
      if (montant > 0) evenements.push({ type: 'indemnite_compensatrice', employeeId: e.id, employee: `${e.prenom} ${e.nom}`, date: e.dateDepart, montantUnique: montant });
    });

    evenements.sort((a, b) => a.date.localeCompare(b.date));
    const impactMensuelTotal = round2(evenements.reduce((sum, ev) => sum + (ev.impactMensuel || 0), 0));
    const sortiesPonctuelles = round2(evenements.reduce((sum, ev) => sum + (ev.montantUnique || 0), 0));

    return { jours, dateLimite, coutMensuelProjete: round2(coutMensuelActuel + impactMensuelTotal), sortiesPonctuelles, evenements };
  });

  return { coutMensuelActuel, horizons };
}

// §roadmap différenciation point #8 (01/09/2026) : "suivi automatique des fins de période d'essai
// [...] avec les fenêtres de préavis légales calculées". Article L1221-25 du Code du travail (en
// vigueur depuis le 26/06/2014, vérifié sur Légifrance le 01/09/2026) : quand l'EMPLOYEUR met fin à
// la période d'essai (renouvellement inclus), le salarié doit être prévenu au moins :
//   24h avant 8 jours de présence · 48h entre 8 jours et 1 mois · 2 semaines après 1 mois ·
//   1 mois après 3 mois.
// Le même article précise que "la période d'essai [...] ne peut être prolongée du fait de la durée
// du délai de prévenance" : le délai se compte donc EN AMONT de la date de fin prévue. La présence
// est estimée ici à cette date de fin (la loi ne précise pas explicitement le point de mesure ; la
// date de fin est l'estimation la plus proche du moment réel où l'employeur déciderait de notifier).
// ESTIMATION INDICATIVE, comme les autres calculs légaux de ce fichier (calculateIndemniteCompensatrice
// ci-dessus) — à confirmer avec votre expert-comptable/juriste avant toute rupture de période d'essai,
// l'enjeu (indemnité compensatrice en cas de non-respect) étant réel en cas d'erreur.
//
// Volontairement PAS de fonction équivalente pour une fin de CDD à échéance normale : contrairement à
// la période d'essai, aucun délai de préavis légal général n'existe pour l'arrivée à terme d'un CDD
// (le contrat s'arrête simplement à la date prévue) — il n'y a donc rien de comparable à calculer.
function getDelaiPrevenanceFinEssai(employee) {
  if (!employee.dateEmbauche || !employee.dateFinPeriodeEssai) return null;
  const debut = parseISODateLocal(employee.dateEmbauche);
  const fin = parseISODateLocal(employee.dateFinPeriodeEssai);
  if (Number.isNaN(debut.getTime()) || Number.isNaN(fin.getTime()) || fin <= debut) return null;

  const huitJours = addDays(debut, 8);
  const unMois = addMonths(debut, 1);
  const troisMois = addMonths(debut, 3);

  let delaiLabel, dateLimitePrevenance;
  if (fin < huitJours) { delaiLabel = '24 heures'; dateLimitePrevenance = addDays(fin, -1); }
  else if (fin < unMois) { delaiLabel = '48 heures'; dateLimitePrevenance = addDays(fin, -2); }
  else if (fin < troisMois) { delaiLabel = '2 semaines'; dateLimitePrevenance = addDays(fin, -14); }
  else { delaiLabel = '1 mois'; dateLimitePrevenance = addMonths(fin, -1); }

  return { delaiLabel, dateLimitePrevenance: toISODate(dateLimitePrevenance) };
}

// ---- Indicateurs du tableau de bord Propriétaire ----

const JOURS_OUVRES_PAR_AN = 218; // moyenne France (jours ouvrés hors fériés/congés), utilisée comme base de taux

function calculateAverageAnciennete(employees) {
  const actifs = employees.filter(e => e.statut === 'Actif' && e.dateEmbauche);
  if (!actifs.length) return 0;
  const now = new Date();
  const totalAnnees = actifs.reduce((sum, e) => {
    const start = parseISODateLocal(e.dateEmbauche);
    if (Number.isNaN(start.getTime())) return sum;
    return sum + (now - start) / (365.25 * 24 * 3600 * 1000);
  }, 0);
  return round2(totalAnnees / actifs.length);
}

/** Simplification : sorties sur 12 mois / effectif moyen sur la période (effectif moyen = (début + fin) / 2).
 * §correctif bug sweep 19/08/2026 : `depuis` doit rester une CHAÎNE ISO pour être comparable à
 * dateDepart/dateEmbauche (chaînes) — auparavant addDays() renvoyait un objet Date, comparé à des
 * chaînes via >=/<= (toujours faux après coercition), ce qui maintenait sorties/entrees à 0 et
 * affichait un taux de rotation systématiquement nul. */
function calculateTurnoverRate(employees, refDate) {
  const ref = refDate || new Date();
  const refStr = toISODate(ref);
  const depuis = toISODate(addDays(ref, -365));
  const sorties = employees.filter(e => e.dateDepart && e.dateDepart >= depuis && e.dateDepart <= refStr).length;
  const entrees = employees.filter(e => e.dateEmbauche && e.dateEmbauche >= depuis && e.dateEmbauche <= refStr).length;
  // Les salariés archivés restent dans la liste reçue (une sortie se traduit presque toujours par un
  // archivage, voir setArchived) pour être comptés parmi les sorties, mais jamais dans l'effectif actuel.
  const effectifFin = getEffectifEnPoste(employees, ref).length;
  const effectifDebut = Math.max(0, effectifFin - entrees + sorties);
  const effectifMoyen = (effectifDebut + effectifFin) / 2;
  if (!effectifMoyen) return 0;
  return round2((sorties / effectifMoyen) * 100);
}

/** Simplification : les arrêts maladie validés servent de proxy à l'absentéisme, rapportés aux jours ouvrés théoriques de l'effectif actif. */
function calculateAbsenteeismRate(employees, leaveRequests, leaveTypes, year) {
  const maladieTypeIds = getLeaveTypeIdsByName(leaveTypes, 'Maladie');
  if (!maladieTypeIds.length) return 0;
  const actifsIds = new Set(employees.filter(e => e.statut === 'Actif').map(e => e.id));
  const joursAbsence = leaveRequests
    .filter(r => r.statut === 'Validé' && maladieTypeIds.includes(r.typeId) && actifsIds.has(r.employeeId) && String(r.dateDebut).startsWith(String(year)))
    .reduce((sum, r) => sum + (r.nbJours || 0), 0);
  const joursTheoriques = actifsIds.size * JOURS_OUVRES_PAR_AN;
  if (!joursTheoriques) return 0;
  return round2((joursAbsence / joursTheoriques) * 100);
}

// §"Radar Seuils" (roadmap différenciation #1, 01/09/2026) : "scan mensuel automatique de l'effectif
// actif [...] alerte au franchissement de 11, 50 ou 250 salariés, avec la liste des obligations qui
// s'activent [...] et leur échéance légale calculée." Effectif = même notion simple déjà utilisée
// ailleurs sur ce tableau de bord (nombre de salariés actifs, voir calculateTurnoverRate) — PAS le
// calcul légal pondéré de l'effectif (Art. L1111-2/L1111-3 : temps partiel/CDD/intérim proratisés,
// certains contrats exclus), volontairement hors périmètre ("l'effectif actif déjà calculé").
//
// Reconstruit l'effectif à une date passée à partir des dates d'embauche/départ déjà enregistrées —
// ne peut refléter que l'historique RÉELLEMENT saisi dans Nexus (un salarié parti avant l'adoption de
// l'outil et jamais renseigné n'y apparaît pas). Limite explicite, rappelée dans le disclaimer UI.
/** Audit du 26/11/2026 — UNE SEULE définition de l'effectif et de la masse salariale, utilisée par le tableau de bord, la vue groupe, le radar de trésorerie, les seuils d'effectif
 * et le turnover (auparavant quatre variantes : statut seul, dates seules, archive seule, archive + statut).
 * « En poste » à une date = déjà embauché (une fiche sans date d'embauche compte aujourd'hui), pas encore parti ; pour aujourd'hui ou une date future, il faut en plus que la fiche
 * ne soit pas archivée et que le statut soit « Actif » ; pour une date passée, l'historique est reconstitué depuis les dates (une fiche sans date d'embauche n'y figure pas).
 * Ce n'est PAS l'effectif légal pondéré (temps partiel, CDD, intérim : art. L1111-2 et suivants), ni le nombre de comptes facturés (l'abonnement compte les fiches non archivées). */
function estEnPoste(employee, refDate) {
  const date = toISODate(toRefDate(refDate));
  const aujourdhui = toISODate(new Date());
  if (employee.dateEmbauche && employee.dateEmbauche > date) return false;
  if (employee.dateDepart && employee.dateDepart <= date) return false;
  if (date >= aujourdhui) return !employee.archive && employee.statut === 'Actif';
  return Boolean(employee.dateEmbauche);
}
function getEffectifEnPoste(employees, refDate) {
  const ref = refDate || new Date();
  return employees.filter(e => estEnPoste(e, ref));
}
function getMasseSalarialeEnPoste(employees, refDate) {
  return round2(getEffectifEnPoste(employees, refDate).reduce((somme, e) => somme + (Number(e.salaireBrutMensuel) || 0), 0));
}

function getEffectifActifAt(employees, date) {
  return getEffectifEnPoste(employees, date).length;
}

// Seuils harmonisés par la loi PACTE (n°2019-486 du 22/05/2019, en vigueur depuis le 01/01/2020),
// vérifiés le 01/09/2026 (economie.gouv.fr, service-public.fr, sources professionnelles concordantes
// — LégiSocial, Talvio, Orcom) :
//   - 11 salariés : CSE obligatoire (Art. L2311-2), applicable 12 mois après un franchissement CONTINU.
//   - 50 salariés : règlement intérieur (Art. L1311-2, même délai de 12 mois que le CSE) et BDESE
//     (support du CSE à "missions élargies" à ce seuil) ; en revanche la participation aux résultats,
//     la participation à l'effort de construction (PEEC) et les autres obligations harmonisées par la
//     loi PACTE suivent la règle générale des 5 ANNÉES CIVILES CONSÉCUTIVES — deux délais DIFFÉRENTS
//     au même seuil, jamais confondus ici (obligationsCourtDelai vs obligationsLongDelai).
//   - 250 salariés : référent handicap et référent de lutte contre les agissements sexistes/
//     harcèlement sexuel deviennent obligatoires ; l'index égalité professionnelle (déjà obligatoire
//     dès 50 salariés avec 4 indicateurs) passe à 5 indicateurs — pas une nouveauté du seuil, une
//     extension de calcul.
// ESTIMATION INDICATIVE, volontairement simplifiée sur 2 délais génériques (12 mois / 5 ans) — la
// réalité comporte des nuances propres à chaque obligation qu'un expert-comptable/juriste social peut
// seul confirmer. Ne remplace jamais un audit de conformité réel.
const SEUILS_EFFECTIF = [
  { seuil: 11, obligationsCourtDelai: ['Mise en place du CSE (comité social et économique)'], obligationsLongDelai: [] },
  {
    seuil: 50,
    obligationsCourtDelai: ['Règlement intérieur', 'BDESE (base de données économiques, sociales et environnementales)', 'CSE à missions élargies'],
    obligationsLongDelai: ['Participation aux résultats', 'Participation à l\'effort de construction (PEEC)']
  },
  {
    seuil: 250,
    obligationsCourtDelai: ['Référent handicap', 'Référent de lutte contre les agissements sexistes et le harcèlement sexuel', 'Index égalité professionnelle : passage à 5 indicateurs'],
    obligationsLongDelai: []
  }
];

// Pour chaque seuil déjà franchi, recule mois par mois (jusqu'à 61, marge d'un mois au-delà des 5 ans
// nécessaires pour le délai le plus long) tant que l'effectif était déjà au moins égal au seuil, afin
// de déterminer depuis quand le franchissement est CONTINU (retombé sous le seuil entre-temps = le
// compteur recommencerait à zéro à la loi, mais ce cas n'arrive jamais ici puisqu'on s'arrête au
// premier mois qui repasse sous le seuil).
function getSeuilsEffectifStatus(employees, refDate) {
  const ref = toRefDate(refDate);
  const effectifActuel = getEffectifActifAt(employees, ref);

  return SEUILS_EFFECTIF.map(({ seuil, obligationsCourtDelai, obligationsLongDelai }) => {
    if (effectifActuel < seuil) return { seuil, franchi: false, effectifActuel };

    // §correctif audit du 31/08/2026 : reculer via addMonths(curseur, -1) à partir du curseur DÉJÀ
    // clampé (ex. 31 mai -> 30 avril) fait perdre le jour d'origine pour tous les mois suivants (30
    // avril -> 30 mars au lieu de 31 mars, qui a pourtant 31 jours) — un décalage qui s'accumule à
    // chaque mois court traversé (février, mois de 30 jours) et fausse progressivement la date
    // d'échantillon. Repartir de `ref` à chaque itération (addMonths(ref, -moisConsecutifs)) élimine
    // cette dérive : chaque mois est calculé indépendamment depuis la même date d'origine, jamais
    // depuis un résultat déjà arrondi par l'itération précédente.
    let moisConsecutifs = 0;
    while (moisConsecutifs < 61 && getEffectifActifAt(employees, addMonths(ref, -moisConsecutifs)) >= seuil) {
      moisConsecutifs++;
    }

    return {
      seuil, franchi: true, effectifActuel, moisConsecutifs,
      depuisDate: toISODate(addMonths(ref, -(moisConsecutifs - 1))),
      courtDelaiApplicable: moisConsecutifs >= 12,
      longDelaiApplicable: moisConsecutifs >= 60,
      obligationsCourtDelai, obligationsLongDelai
    };
  });
}

function getAgePyramidBuckets(employees) {
  const buckets = [
    { label: '< 25 ans', min: 0, max: 24, hommes: 0, femmes: 0, autres: 0, total: 0 },
    { label: '25-34 ans', min: 25, max: 34, hommes: 0, femmes: 0, autres: 0, total: 0 },
    { label: '35-44 ans', min: 35, max: 44, hommes: 0, femmes: 0, autres: 0, total: 0 },
    { label: '45-54 ans', min: 45, max: 54, hommes: 0, femmes: 0, autres: 0, total: 0 },
    { label: '55 ans et +', min: 55, max: 999, hommes: 0, femmes: 0, autres: 0, total: 0 }
  ];
  employees.filter(e => e.statut === 'Actif' && e.dateNaissance).forEach(e => {
    const age = calculateAge(e.dateNaissance);
    if (age === null) return;
    const bucket = buckets.find(b => age >= b.min && age <= b.max);
    if (!bucket) return;
    bucket.total += 1;
    const sexe = getSexe(e);
    if (sexe === 'Homme') bucket.hommes += 1;
    else if (sexe === 'Femme') bucket.femmes += 1;
    // Sexe non renseigné (obligatoire depuis le 18/09/2026, mais une fiche déjà existante peut ne pas
    // encore l'avoir) : compté dans total (toujours) et ici, pour que la vue par genre
    // (§ renderAgePyramidSVG) ne le fasse pas disparaître silencieusement du graphique.
    else bucket.autres += 1;
  });
  return buckets;
}

function getGenderBreakdown(employees) {
  const actifs = employees.filter(e => e.statut === 'Actif');
  const hommes = actifs.filter(e => getSexe(e) === 'Homme').length;
  const femmes = actifs.filter(e => getSexe(e) === 'Femme').length;
  // §retour Betty du 18/09/2026 (point 5) : "Autre" ne peut plus être choisi pour une NOUVELLE fiche
  // (sexe à l'état civil désormais binaire) — une ancienne valeur (employee.genre === 'Autre')
  // reste montrée distinctement plutôt que fondue dans "non renseigné", pour ne jamais effacer un
  // choix explicite déjà fait par l'intéressé avant ce changement.
  const autre = actifs.filter(e => getSexe(e) === '' && e.genre === 'Autre').length;
  const nonRenseigne = actifs.length - hommes - femmes - autre;
  const rows = [
    { label: 'Hommes', value: hommes, color: '#2563eb' },
    { label: 'Femmes', value: femmes, color: '#db2777' }
  ];
  // Distingue "Autre" (choix explicite du salarié) de "Non renseigné" (champ jamais rempli) —
  // les confondre sous une même étiquette effacerait un choix explicite de l'intéressé.
  if (autre > 0) rows.push({ label: 'Autre', value: autre, color: '#7c3aed' });
  if (nonRenseigne > 0) rows.push({ label: 'Non renseigné', value: nonRenseigne, color: '#94a3b8' });
  return rows;
}

/** Types de congés fournis par défaut (paramétrables ensuite via l'écran Congés).
 * §correctif audit du 23/08/2026 (§7.1) : jeu de règles standard confirmé par le client — Congés
 * payés/RTT/Ancienneté/Enfant malade ci-dessous suivent les valeurs qu'il nous a communiquées.
 * Toutes ces valeurs sont SUPPLÉTIVES : la convention collective d'un client peut les relever,
 * jamais les abaisser (à afficher dans l'interface, voir renderParametresTypesAbsences).
 *
 * §correctif retour QA du 26/08/2026 (point 5.1) : les 3 types "événements familiaux" (Mariage/
 * PACS, Décès, Naissance/adoption) SONT bien présents ci-dessous — le commentaire précédent ici
 * affirmait le contraire ("volontairement absents... en attente de l'expert-comptable"), ce qui
 * était faux et risquait de rester non vérifié. Décision : on les GARDE (les retirer supprimerait
 * une fonctionnalité déjà utilisable par des entreprises clientes existantes) mais on documente
 * explicitement, dans la description de chaque type concerné, ce qui reste une simplification à
 * vérifier au cas par cas.
 *
 * §correctif retour QA du 27/08/2026 (point 7.1, expert-comptable : "mettre le minimum légal et
 * que ce soit modifiable") : "Décès" masquait une vraie différence légale selon le lien de parenté
 * (une durée unique, 5 jours, pour un texte qui distingue 3 jours pour un proche et 12-14 jours
 * pour un enfant) — corrigé en 3 jours + un nouveau type dédié "Décès d'un enfant" (12 jours).
 * Ajout aussi de "Mariage d'un enfant" (1 jour) et "Annonce de handicap ou maladie grave d'un
 * enfant" (10 jours), absents jusqu'ici. Toutes les valeurs vérifiées en direct sur Légifrance
 * (Art. L3142-4, version en vigueur au 27/08/2026 — cet article a été modifié en 2026, donc jamais
 * présumées de mémoire) plutôt que devinées. Ces 3 nouveaux types sont automatiquement proposés aux
 * entreprises déjà existantes via ensureDefaultLeaveTypesBackfilled (ci-dessus) à leur prochaine
 * connexion — jamais en écrasant une valeur qu'une entreprise aurait déjà personnalisée sur un type
 * du même nom : seuls les types VRAIMENT ABSENTS sont ajoutés, jamais mis à jour. */
function seedLeaveTypes() {
  const rows = [
    ['Congés payés', '🏖️', '#2563eb', 30, 'Mensuelle', true, false, ['manager'], 'conge'],
    ['RTT', '⏱️', '#7c3aed', 12, 'Mensuelle', true, false, ['manager'], 'conge'],
    ['Ancienneté', '🎖️', '#0891b2', 0, 'Annuelle', true, false, ['manager'], 'autre'],
    ['Maladie', '🌡️', '#16a34a', 0, 'Illimitée', false, true, ['rh'], 'autre'],
    // §retour Betty du 16/09/2026 (légende du Calendrier entreprise) : ces 7 types d'événements
    // familiaux, tous rares, partagent désormais la couleur du type "Exceptionnel" ci-dessous
    // (#d97706) plutôt qu'une teinte chacun — moins de couleurs différentes dans la légende. Les
    // entreprises déjà créées sont recolorées une seule fois par DB.getLeaveTypes() ci-dessus.
    ['Mariage / PACS', '💍', '#d97706', 4, 'Annuelle', true, true, ['manager', 'rh'], 'autre'],
    ['Mariage d\'un enfant', '💍', '#d97706', 1, 'Annuelle', true, true, ['manager', 'rh'], 'autre'],
    ['Décès', '🕊️', '#d97706', 3, 'Annuelle', true, true, ['rh'], 'autre'],
    ['Décès d\'un enfant', '🕊️', '#d97706', 12, 'Annuelle', true, true, ['rh'], 'autre'],
    ['Annonce de handicap ou maladie grave d\'un enfant', '🎗️', '#d97706', 10, 'Annuelle', true, true, ['rh'], 'autre'],
    ['Enfant malade', '🤒', '#d97706', 3, 'Annuelle', false, true, ['manager'], 'autre'],
    ['Formation', '📚', '#059669', 5, 'Annuelle', true, false, ['manager', 'rh'], 'autre'],
    ['Naissance / adoption', '👶', '#d97706', 3, 'Annuelle', true, true, ['rh'], 'autre'],
    ['Proche aidant', '🤝', '#8b5cf6', 0, 'Illimitée', false, true, ['rh'], 'autre'],
    ['Sans solde', '🚫', '#6b7280', 0, 'Illimitée', false, false, ['manager', 'proprietaire'], 'autre'],
    ['Exceptionnel', '⭐', '#d97706', 3, 'Annuelle', true, false, ['rh'], 'autre']
  ];

  return rows.map((row, i) => {
    const [nom, icone, couleur, nombreAnnuel, acquisition, paye, justificatifObligatoire, workflow, categorie] = row;
    const type = Object.assign(makeEmptyLeaveType(), {
      id: generateId('lt'),
      ordre: i,
      nom, icone, couleur, nombreAnnuel, acquisition, paye, justificatifObligatoire, workflow, categorie,
      saisiParSalarie: nom.toLowerCase() !== 'maladie', // §24 : arrêts maladie saisis uniquement par les RH
      illimite: acquisition === 'Illimitée'
    });

    if (nom === 'Congés payés') {
      // 2,5 jours ouvrables/mois = 30 jours ouvrables/an (valeur par défaut ci-dessus), période de
      // référence légale du 1er juin au 31 mai, report nul par défaut (reportCompteur: 'aucun',
      // déjà la valeur par défaut de makeEmptyLeaveType — pas besoin de le répéter ici).
      type.uniteDecompte = 'ouvrables';
      type.dateClotureCompteur = '05-31';
      type.description = 'Règle légale par défaut, supplétive : 2,5 jours ouvrables par mois travaillé (30 j/an), période du 1er juin au 31 mai. Votre convention collective peut la relever, jamais l\'abaisser.';
    }
    if (nom === 'RTT') {
      // Créé mais INACTIF par défaut : aucune règle légale unique n'existe pour les RTT (contrairement
      // aux congés payés) — à activer et ajuster une fois la convention/l'accord d'entreprise connu.
      type.actif = false;
      type.description = 'Inactif par défaut : pas de règle légale unique. Ordres de grandeur usuels : environ 23 jours/an pour un forfait 39h hebdo, 10 à 12 jours/an pour un forfait 218 jours. Concerne en général les salariés au forfait ou au-delà de 35h/semaine. À activer et ajuster une fois votre accord d\'entreprise confirmé.';
    }
    if (nom === 'Ancienneté') {
      // §7.18 : paliers dans CE seul type plutôt que 4 types distincts — barème standard communiqué
      // par le client (+1j à 5 ans, +2 à 10, +3 à 15, +4 à 20 ; non cumulatif, voir
      // resolveAncienneteAcquisAnnuel). nombreAnnuel reste à 0, ignoré tant que des paliers existent.
      type.paliersAnciennete = [
        { ancienneteMin: 5, jours: 1 },
        { ancienneteMin: 10, jours: 2 },
        { ancienneteMin: 15, jours: 3 },
        { ancienneteMin: 20, jours: 4 }
      ];
      type.description = 'Barème standard, supplétif : +1 jour à 5 ans d\'ancienneté, +2 à 10 ans, +3 à 15 ans, +4 à 20 ans (non cumulatif). Votre convention collective peut le relever, jamais l\'abaisser.';
    }
    // §retour Betty du 22/09/2026 (défaut 1.2, "les droits annuels sont affichés au prorata du temps
    // écoulé") : les 9 types d'événements familiaux/enfant malade/formation/exceptionnel ci-dessous
    // sont des droits légalement OUVERTS EN TOTALITÉ dès le premier jour de la période, jamais
    // accumulés au fil du temps — contrairement à Congés payés/RTT/Ancienneté au-dessus, qui restent
    // 'progressive' (valeur par défaut de makeEmptyLeaveType, jamais écrite ici).
    if (['Mariage / PACS', 'Mariage d\'un enfant', 'Décès', 'Décès d\'un enfant', 'Annonce de handicap ou maladie grave d\'un enfant', 'Enfant malade', 'Formation', 'Naissance / adoption', 'Exceptionnel'].includes(nom)) {
      type.natureAcquisition = 'ouverte';
    }
    if (nom === 'Décès') {
      // §correctif retour QA du 27/08/2026 (points 2.4/7.1, confirmé par l'expert-comptable :
      // "mettre le minimum légal, modifiable") : Art. L3142-4 du Code du travail (dans sa version
      // en vigueur au 27/08/2026) fixe 3 jours pour le décès du conjoint/partenaire de PACS/
      // concubin/père/mère/beau-père/belle-mère/frère/sœur — DISTINCT du décès d'un enfant (durée
      // bien plus longue, voir le nouveau type "Décès d'un enfant" ci-dessous, qui existait
      // auparavant confondu dans une seule valeur "5 jours" ici). Vérifié en direct sur Légifrance
      // au moment du correctif plutôt que présumé de mémoire — cet article a été modifié en 2026.
      type.description = 'Minimum légal (Art. L3142-4, décès du conjoint/partenaire de PACS/concubin/père/mère/beau-parent/frère/sœur) : 3 jours ouvrables. Pour le décès d\'un enfant, voir le type dédié "Décès d\'un enfant" (durée légale bien plus longue). Votre convention collective peut relever cette durée, jamais l\'abaisser.';
    }
    if (nom === 'Décès d\'un enfant') {
      type.description = 'Minimum légal (Art. L3142-4) : 12 jours ouvrables, porté à 14 jours si l\'enfant avait moins de 25 ans OU si l\'enfant décédé était lui-même parent (quel que soit son âge dans ce cas). Ce deuxième seuil n\'est pas automatisé (l\'application ne connaît pas l\'âge de l\'enfant décédé ni sa situation familiale) : ajustez manuellement le nombre de jours de la demande au cas par cas.';
    }
    if (nom === 'Mariage d\'un enfant') {
      type.description = 'Minimum légal (Art. L3142-4) : 1 jour ouvrable. Distinct du mariage/PACS du salarié lui-même (voir le type "Mariage / PACS", 4 jours).';
    }
    if (nom === 'Annonce de handicap ou maladie grave d\'un enfant') {
      type.description = 'Minimum légal (Art. L3142-4) : 10 jours ouvrables, pour l\'annonce d\'un handicap, d\'une pathologie chronique nécessitant un apprentissage thérapeutique, ou d\'un cancer chez un enfant.';
    }
    if (nom === 'Mariage / PACS' || nom === 'Naissance / adoption') {
      type.description = 'Durée légale par défaut (Art. L3142-4), supplétive. Votre convention collective peut la relever, jamais l\'abaisser. À vérifier avec votre expert-comptable si vous n\'êtes pas certain(e) qu\'elle s\'applique telle quelle à votre situation.';
    }
    if (nom === 'Enfant malade') {
      // §retour Betty du 22/09/2026 (point 3.2, "bloc Enfants") : la bonification à 5 jours est
      // désormais automatique, voir getEnfantMaladeBonus (calculée depuis employee.enfants) — ce
      // type n'a plus besoin d'un ajustement manuel pour ce cas précis.
      type.description = '3 jours par an, non rémunéré (valeur supplétive légale). Porté automatiquement à 5 jours si un enfant du salarié a moins d\'un an, ou si le salarié a au moins 3 enfants de moins de 16 ans (voir le bloc "Enfants" de la fiche salarié).';
    }
    return type;
  });
}

// ---------------------------------------------------------------------------
// Calendrier — jours fériés, vacances scolaires
// ---------------------------------------------------------------------------

/** `new Date("YYYY-MM-DD")` parse en UTC minuit (spécification ECMA-262), alors que .getDate()/
 * .setDate()/.getFullYear() etc. lisent/écrivent en heure LOCALE — pour un fuseau en retard sur
 * UTC, ce décalage peut faire lire la veille (ex. UTC minuit le 10 devient 19h locale le 9),
 * provoquant un jour de décalage dans tout calcul de date qui mélange les deux. Cette fonction
 * construit directement une date locale à partir des composants texte, sans jamais passer par
 * l'interprétation UTC de la chaîne — à utiliser à la place de `new Date(dateStr)` partout où
 * dateStr est un "YYYY-MM-DD" destiné à un calcul calendaire local (ajout/soustraction de jours,
 * calcul de semaine...). */
function parseISODateLocal(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function toISODate(date) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function addDays(date, days) {
  const d = new Date(date);
  d.setDate(d.getDate() + days);
  return d;
}

/** Ajoute des mois à une date en évitant le débordement de fin de mois (ex: 31 janvier + 1 mois
 * ne doit pas donner le 3 mars via un débordement silencieux — on cale sur le dernier jour du
 * mois cible, ex: 28/29 février). */
function addMonths(date, months) {
  const day = date.getDate();
  const d = new Date(date.getFullYear(), date.getMonth() + months, 1);
  const daysInTargetMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  d.setDate(Math.min(day, daysInTargetMonth));
  return d;
}

/** Les 7 dates (Lundi → Dimanche) de la semaine contenant la date donnée. */
function getWeekDatesContaining(dateStr) {
  const d = parseISODateLocal(dateStr);
  const monday = new Date(d.getFullYear(), d.getMonth(), d.getDate() - ((d.getDay() + 6) % 7));
  return Array.from({ length: 7 }, (_, i) => new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + i));
}

/** Calcule la date de Pâques pour une année donnée (algorithme de Gauss). */
function getEasterDate(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(year, month - 1, day);
}

/** Jours fériés légaux français, calculés automatiquement pour n'importe quelle année. */
function getFrenchPublicHolidays(year) {
  const easter = getEasterDate(year);
  const holidays = [
    [`${year}-01-01`, 'Jour de l\'an'],
    [toISODate(addDays(easter, 1)), 'Lundi de Pâques'],
    [`${year}-05-01`, 'Fête du travail'],
    [`${year}-05-08`, 'Victoire 1945'],
    [toISODate(addDays(easter, 39)), 'Ascension'],
    [toISODate(addDays(easter, 50)), 'Lundi de Pentecôte'],
    [`${year}-07-14`, 'Fête nationale'],
    [`${year}-08-15`, 'Assomption'],
    [`${year}-11-01`, 'Toussaint'],
    [`${year}-11-11`, 'Armistice 1918'],
    [`${year}-12-25`, 'Noël']
  ];
  return holidays.map(([date, label]) => ({ date, label }));
}

/** §retour Betty du 18/09/2026 (point 3, "calcul automatique pour forfait jours") : formule qu'elle
 * a donnée elle-même : 365 (ou 366) jours dans l'année, moins les week-ends, moins 25 jours de
 * congés payés (droit légal plein, 5 semaines), moins les jours fériés tombant en semaine, moins le
 * nombre de jours du forfait = le nombre de jours de RTT restant. RESTE UNE ESTIMATION tant qu'aucun
 * accord d'entreprise n'encadre le forfait jours (elle l'a explicitement signalé, aucun accord au
 * dossier à ce jour) : à afficher à titre indicatif uniquement, JAMAIS à injecter automatiquement
 * dans un compteur RTT réel sans confirmation explicite de sa part (voir regimeRTT ci-dessous,
 * makeEmptyEmployee) — c'est une décision métier, pas un blocage technique.
 */
function calculerJoursRTTAutoForfaitJours(annee, nombreJoursForfait) {
  const debut = new Date(annee, 0, 1);
  const fin = new Date(annee, 11, 31);
  const nbJoursAnnee = Math.round((fin - debut) / 86400000) + 1;
  let weekEnds = 0;
  for (let d = new Date(debut); d <= fin; d = addDays(d, 1)) {
    const jour = d.getDay();
    if (jour === 0 || jour === 6) weekEnds++;
  }
  const feriesEnSemaine = getFrenchPublicHolidays(annee).filter(h => {
    const jour = parseISODateLocal(h.date).getDay();
    return jour !== 0 && jour !== 6;
  }).length;
  return nbJoursAnnee - weekEnds - 25 - feriesEnSemaine - (Number(nombreJoursForfait) || 218);
}

/** getFrenchPublicHolidays() + les jours fériés ajoutés manuellement par l'entreprise
 * (settings.joursFeriesPersonnalises) — à utiliser partout où "les jours fériés de l'année" sont
 * consultés pour que l'ajout d'un jour se répercute vraiment partout (calendriers, tickets
 * restaurant...), pas seulement sur l'écran Paramètres où on l'a saisi.
 *
 * §8 sprint amélioration : chaque jour porte maintenant travaillable (par défaut personne ne
 * travaille, comme le comportement historique) et exceptionsCategories (ex. les Commerciaux
 * travaillent ce jour-là). settings.feriesOverrides permet de personnaliser un férié NATIONAL
 * (jamais stocké tel quel, seulement calculé) sans avoir à le dupliquer dans joursFeriesPersonnalises. */
function getAllPublicHolidays(year, settings) {
  const overrides = settings?.feriesOverrides || {};
  const reglesToutesAnnees = settings?.feriesReglesToutesAnnees || {};
  const noms = settings?.feriesNoms || {};
  const national = getFrenchPublicHolidays(year).map(h => ({
    travaillable: false,
    exceptionsCategories: [],
    ...h,
    labelOriginal: h.label,
    ...(reglesToutesAnnees[h.label] || {}),
    ...(overrides[h.date] || {}),
    label: noms[h.label] || h.label
  }));
  const custom = (settings?.joursFeriesPersonnalises || [])
    .filter(h => h.date && h.date.startsWith(String(year)))
    .map(h => ({ travaillable: false, exceptionsCategories: [], ...h, custom: true }));
  return national.concat(custom);
}

/** Un salarié travaille-t-il réellement ce jour ? (§8 jours fériés + §9 fermetures, tous deux
 * consultés ici) — centralise ce qui était avant un simple `holidays.some(h => h.date === dateStr)`
 * disséminé (calcul des tickets restaurant, calendriers). Une exception par catégorie de salarié
 * (ex. "les Commerciaux travaillent ce jour") l'emporte toujours sur la valeur par défaut du jour. */
function isJourTravaillePourSalarie(dateStr, employee, settings, categoriesSalarie) {
  const categories = categoriesSalarie || settings.categoriesSalarie || [];
  const empCategorieId = getEffectiveCategorieSalarieId(employee, categories);

  const year = Number(dateStr.slice(0, 4));
  // Plusieurs entrées peuvent tomber le même jour (par exemple « Lundi de Pentecôte » et un « Pentecôte cadres » ajouté à côté) : une exception prévue pour la catégorie du salarié
  // dans N'IMPORTE LAQUELLE l'emporte ; à défaut, c'est la règle par défaut de la première entrée (le férié national s'il y en a un).
  const feriesDuJour = getAllPublicHolidays(year, settings).filter(h => h.date === dateStr);
  if (feriesDuJour.length) {
    for (const h of feriesDuJour) {
      const exception = (h.exceptionsCategories || []).find(ex => ex.categorieSalarieId === empCategorieId);
      if (exception) return exception.travaillable;
    }
    return feriesDuJour[0].travaillable;
  }

  const fermeture = (settings.fermetures || []).find(f => dateStr >= f.dateDebut && dateStr <= f.dateFin);
  if (fermeture) {
    const exception = (fermeture.exceptionsCategories || []).find(ex => ex.categorieSalarieId === empCategorieId);
    return exception ? exception.travaillable : false;
  }

  return true;
}

/** §correctif audit du 23/08/2026 (§7.5) : nombre de jours décomptés pour UN salarié sur la durée
 * d'une fermeture imposée. Ne peut PAS réutiliser computeWorkingDays tel quel : celui-ci s'appuie
 * sur isJourTravaillePourSalarie, qui exclut justement les jours de CETTE fermeture (c'est ce qui
 * la rend gratuite par défaut) — on retomberait systématiquement sur 0. On réévalue donc chaque
 * jour avec les MÊMES règles (jours travaillés du salarié, jours fériés et exceptions par
 * catégorie, AUTRES fermetures) en ignorant explicitement cette fermeture précise. */
function countFermetureDecompteDays(fermeture, employee, settings) {
  const settingsSansCetteFermeture = { ...settings, fermetures: (settings.fermetures || []).filter(f => f.id !== fermeture.id) };
  const start = parseISODateLocal(fermeture.dateDebut);
  const end = parseISODateLocal(fermeture.dateFin);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) return 0;
  const joursTravailles = employee.joursTravailles && employee.joursTravailles.length ? employee.joursTravailles : ['Lun', 'Mar', 'Mer', 'Jeu', 'Ven'];
  const dayLabels = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
  let count = 0;
  const cursor = new Date(start);
  while (cursor <= end) {
    const dateStr = toISODate(cursor);
    if (joursTravailles.includes(dayLabels[cursor.getDay()]) && isJourTravaillePourSalarie(dateStr, employee, settingsSansCetteFermeture)) count += 1;
    cursor.setDate(cursor.getDate() + 1);
  }
  return count;
}

/** §correctif audit du 23/08/2026 (§7.5) : matérialise (ou retire) le décompte d'une fermeture
 * imposée en vraies demandes de congé Validé — getLeaveBalance() (plus bas) ne lit de "pris" que
 * dans de vraies demandes, il n'existe aucune comptabilité parallèle possible ici sans dupliquer
 * cette logique. Idempotent et rejouable à chaque enregistrement de la fermeture (dates, type
 * décompté ou salariés concernés modifiés) : repart des demandes déjà générées pour CETTE
 * fermeture (fermetureId), les annule, puis regénère au besoin — jamais de recalcul incrémental
 * fragile. N'annule jamais une demande qu'un humain a modifiée depuis (statut déjà différent de
 * Validé, ex. déjà annulée manuellement) : elle sort simplement du mécanisme automatique. */
async function applyFermetureDecompte(fermeture) {
  const dejaGenerees = DB.getLeaveRequests().filter(r => r.fermetureId === fermeture.id);
  for (const r of dejaGenerees) {
    if (r.statut === 'Validé') {
      DB.updateLeaveRequest(r.id, { statut: 'Annulé', fermetureId: null });
    }
  }

  if (!fermeture.decompteTypeId) return { genere: 0 };

  const settings = DB.getSettings();
  const categories = DB.getCategoriesSalarie();
  const employees = DB.getEmployees().filter(e => !e.archive && e.statut === 'Actif');
  let genere = 0;
  for (const employee of employees) {
    const empCategorieId = getEffectiveCategorieSalarieId(employee, categories);
    const exception = (fermeture.exceptionsCategories || []).find(ex => ex.categorieSalarieId === empCategorieId);
    if (exception && exception.travaillable) continue; // travaille malgré la fermeture : rien à décompter

    const nbJours = countFermetureDecompteDays(fermeture, employee, settings);
    if (nbJours <= 0) continue;

    DB.addFermetureLeaveRequest({
      employeeId: employee.id,
      typeId: fermeture.decompteTypeId,
      dateDebut: fermeture.dateDebut,
      dateFin: fermeture.dateFin,
      demiJournee: null,
      nbJours,
      commentaire: `Fermeture imposée : ${fermeture.nom}`,
      fermetureId: fermeture.id
    });
    genere += 1;
  }
  return { genere };
}

/** Retourne la période de vacances scolaires en cours pour une date et une zone, s'il y en a une. */
function findSchoolHolidayPeriod(dateStr, zone, schoolHolidays) {
  return schoolHolidays.periodes.find(p => p.zones.includes(zone) && dateStr >= p.debut && dateStr <= p.fin) || null;
}

/** §sprint refonte UX : le "bug d'octobre" venait de ce que le mois affiché tombait au-delà de la
 * dernière période connue de l'année scolaire configurée (le seed ne couvre qu'une seule année,
 * jamais mise à jour automatiquement — des dates de vacances scolaires officielles ne peuvent pas
 * être calculées, seulement saisies). Utilitaire GÉNÉRAL (pas spécifique à un mois) pour détecter ce
 * manque de couverture, réutilisé par le calendrier et par Paramètres → Vacances scolaires. */
function isMonthBeyondSchoolYearCoverage(year, month, schoolHolidays) {
  if (!schoolHolidays || !schoolHolidays.periodes || !schoolHolidays.periodes.length) return true;
  const coverageEnd = schoolHolidays.periodes.reduce((max, p) => (p.fin > max ? p.fin : max), schoolHolidays.periodes[0].fin);
  const monthStart = toISODate(new Date(year, month, 1));
  return monthStart > coverageEnd;
}

/**
 * Vacances scolaires françaises par zone (données officielles, à mettre à jour chaque
 * année scolaire). Stockées comme données paramétrables plutôt que codées dans le calcul,
 * pour rester modifiables depuis un futur écran Paramètres.
 */
function seedSchoolHolidays() {
  return {
    anneeScolaire: '2025-2026',
    periodes: [
      { nom: 'Vacances de la Toussaint', debut: '2025-10-18', fin: '2025-11-02', zones: ['A', 'B', 'C'] },
      { nom: 'Vacances de Noël', debut: '2025-12-20', fin: '2026-01-04', zones: ['A', 'B', 'C'] },
      { nom: 'Vacances d\'hiver', debut: '2026-02-07', fin: '2026-02-22', zones: ['A'] },
      { nom: 'Vacances d\'hiver', debut: '2026-02-14', fin: '2026-03-01', zones: ['C'] },
      { nom: 'Vacances d\'hiver', debut: '2026-02-21', fin: '2026-03-08', zones: ['B'] },
      { nom: 'Vacances de printemps', debut: '2026-04-04', fin: '2026-04-19', zones: ['A'] },
      { nom: 'Vacances de printemps', debut: '2026-04-11', fin: '2026-04-26', zones: ['C'] },
      { nom: 'Vacances de printemps', debut: '2026-04-18', fin: '2026-05-03', zones: ['B'] },
      { nom: 'Vacances d\'été', debut: '2026-07-04', fin: '2026-08-31', zones: ['A', 'B', 'C'] }
    ]
  };
}

/** Données de démonstration chargées au premier lancement. */
function seedEmployees() {
  const base = [
    ['M.', 'Julien', 'Moreau', 'Direction', 'Direction générale', 'Directeur général', 'Cadre', 'CDI', '2015-03-02', 'Temps plein', 100, 39, 'Forfait jours', 'proprietaire'],
    ['Mme', 'Camille', 'Lefèvre', 'RH', 'Ressources humaines', 'Responsable RH', 'Cadre', 'CDI', '2018-09-10', 'Temps plein', 100, 37, 'Aucun', 'rh'],
    ['M.', 'Nicolas', 'Girard', 'IT', 'Développement', 'Responsable technique', 'Cadre', 'CDI', '2021-01-11', 'Temps plein', 100, 39, 'Aucun', 'manager'],
    ['Mme', 'Sarah', 'Benali', 'Commercial', 'Commerce', 'Commerciale', 'Non cadre', 'CDD', '2024-06-01', 'Temps plein', 100, 35, 'Aucun', 'salarie'],
    ['M.', 'Thomas', 'Petit', 'Comptabilité', 'Finance', 'Comptable', 'Non cadre', 'CDI', '2019-11-20', 'Temps partiel', 80, 28, 'Aucun', 'comptabilite'],
    ['Mme', 'Léa', 'Dubois', 'Support client', 'Support', 'Technicienne support', 'Non cadre', 'Alternance', '2025-09-01', 'Temps plein', 100, 35, 'Aucun', 'salarie']
  ];

  const employees = base.map((row, i) => {
    const [civilite, prenom, nom, service, equipe, poste, statutPro, typeContrat, dateEmbauche, tempsTravail, pourcentageActivite, horairesHebdo, forfait, role] = row;
    const emp = makeEmptyEmployee();
    const now = new Date().toISOString();
    return Object.assign(emp, {
      id: generateId('emp'),
      matricule: 'SRH-' + String(i + 1).padStart(4, '0'),
      civilite, prenom, nom,
      email: `${prenom}.${nom}`.toLowerCase().replace(/[éè]/g, 'e') + '@sevenrh.fr',
      telephone: '06 12 34 56 ' + String(10 + i).padStart(2, '0'),
      adresse: { rue: `${10 + i} rue des Lilas`, codePostal: '75000', ville: 'Paris' },
      dateNaissance: `19${80 + i}-0${(i % 9) + 1}-1${i}`,
      lieuNaissance: 'Paris',
      numeroSecu: `1 ${80 + i} 0${(i % 9) + 1} 75 001 00${i}`,
      dateEmbauche, service, equipe, poste, statutPro, typeContrat,
      tempsTravail, pourcentageActivite, horairesHebdo, forfait,
      managerIds: [],
      statut: 'Actif',
      dateCreation: now,
      dateModification: now,
      role,
      motDePasse: 'Demo1234'
    });
  });

  // Structure hiérarchique de démonstration : Julien (proprietaire) encadre Camille, Nicolas
  // et Thomas ; Nicolas (manager) encadre Sarah et Léa — de quoi tester un vrai cas
  // "manager avec équipe" plutôt qu'un rattachement uniforme au propriétaire.
  const [julien, camille, nicolas, sarah, thomas, lea] = employees;
  camille.managerIds = [julien.id];
  nicolas.managerIds = [julien.id];
  thomas.managerIds = [julien.id];
  sarah.managerIds = [nicolas.id];
  lea.managerIds = [nicolas.id];

  return employees;
}

/**
 * ===========================================================================
 * Sprint SIRH premium §13/§14 — Architecture préparée, PAS implémentée
 * ===========================================================================
 * Ces deux sections du sprint demandent explicitement de préparer le terrain
 * sans construire les fonctionnalités elles-mêmes. Ce qui suit documente OÙ et
 * COMMENT elles s'intégreraient dans l'architecture actuelle, pour qu'une
 * implémentation future n'ait pas à redécouvrir ces points d'ancrage.
 *
 * ---- §13 : IA (préparation) — pistes à coût maîtrisé, aucune clé API/appel réseau existant ----
 *
 * 1. Détection d'anomalies enrichie (Préparation de paie, §6) : getPaieAnomalies() dans app.js
 *    retourne déjà une liste structurée { severity, type, employee, message }. Un modèle pourrait
 *    s'y greffer en AJOUTANT des entrées (ex. schéma horaire inhabituel d'un salarié par rapport à
 *    son historique) sans toucher au format existant ni aux 3 catégories de sévérité déjà utilisées
 *    par l'UI (badges, sections Bloquantes/Avertissements/Informations).
 * 2. Recherche en langage naturel (Recherche globale, §8) : performGlobalSearch(term) fait déjà du
 *    matching par sous-chaîne sur plusieurs entités (salariés/congés/télétravail/frais/services/
 *    paramètres). Une version IA remplacerait uniquement l'étape de matching interne par un appel à
 *    un modèle qui reformule `term` en filtres structurés, en réutilisant la MÊME forme de résultat
 *    ({ icon, label, sublabel, nav, params }) pour ne rien changer côté rendu/navigation.
 * 3. Résumés (ex. un résumé en une phrase du Centre d'action §7, ou de la fiche salarié) :
 *    fonctionnerait en lecture seule sur des données déjà calculées (renderDashboardActionCenter,
 *    getPaieRows) — jamais de génération qui modifierait des données métier.
 * 4. Aide à la rédaction (champs commentaire/motif des demandes congé/télétravail/frais, §
 *    régularisation) : suggestion de texte optionnelle dans les modales existantes
 *    (openLeaveRequestModal/openTeleworkRequestModal/openExpenseModal), jamais auto-soumise.
 *
 * Dénominateur commun : dans les 4 cas, l'IA resterait un service STATELESS et OPTIONNEL branché en
 * périphérie d'une fonction existante (entrée = données déjà en mémoire, sortie = même format que
 * ce que la fonction produit aujourd'hui) — jamais une dépendance dans le chemin critique (une panne
 * du service IA ne doit jamais bloquer la préparation de paie, la recherche simple ou l'envoi d'une
 * demande). Le jour venu : un point d'entrée unique (ex. `AI.suggest(kind, payload)`) à ajouter dans
 * data.js, avec un flag de configuration (Paramètres) pour l'activer/désactiver par entreprise —
 * cohérent avec le fait que `settings` porte déjà tous les autres réglages activables (§ suivi âge/
 * genre, masse salariale...).
 *
 * ---- §14 : Modules futurs — architecture à anticiper, sans construire ----
 *
 * - Entretiens annuels : nouvelle entité au même niveau que leaveRequests/teleworkRequests/expenses
 *   (un repository dédié suivant EXACTEMENT le même patron que leaveRepository/expenseRepository —
 *   getAll/getById/getForEmployee/create/update), un nouveau NAV_ITEMS avec sa propre permission
 *   dans PERMISSIONS (catalogue §8 existant), un statut/workflow réutilisant advanceWorkflow/
 *   refuseRequest/cancelRequest (déjà génériques, pas spécifiques aux congés).
 * - Gestion des temps (pointage) : le sprint (§ Planning/Horaires, déjà construit) a déjà posé les
 *   horaireMatinDebut/Fin + horaireApresMidiDebut/Fin par salarié et computeDailyHours() — un vrai
 *   pointage ajouterait une entité "relevés" comparés à ces horaires théoriques, sans redéfinir la
 *   notion d'horaire elle-même.
 * - API publique : la couche repository (employeeRepository/leaveRepository/...) est déjà l'unique
 *   point de passage entre les vues et le stockage (voir le commentaire au-dessus de leur
 *   définition) — une API REST future implémenterait ces mêmes méthodes côté serveur sans que
 *   app.js ait à changer d'appelant, seulement la couche data.js changerait de backend
 *   (localStorage → HTTP).
 * - Application mobile : consommerait la même API publique ci-dessus ; aucune UI de ce dépôt n'a
 *   vocation à être réutilisée telle quelle (vanilla JS + rendu chaîne de caractères, pas de
 *   composants), mais le modèle de données et les règles métier (data.js) sont déjà la seule source
 *   de vérité et n'auraient pas à être dupliqués.
 */
