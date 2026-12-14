import { Suspense, lazy, useEffect, useState, type ReactNode } from 'react'
import { BrowserRouter, Navigate, Route, Routes, useParams, useSearchParams } from 'react-router-dom'
import { AppShell } from './components/AppShell'
import { AppearanceSync } from './lib/appearance-sync'
import { visibleSections } from './components/settings/sections'
import { LEGACY_SETTINGS_SECTIONS, openSettings, useSettingsDialog } from './lib/settings-dialog'
import { useInstance } from './lib/instance'
import { noteHref } from './lib/vault'
import { useCurrentUser } from './lib/session'
import { useProjects } from './lib/projects'
import { useUserSettings } from './lib/user-settings'
import { ConversationPage } from './routes/ConversationPage'
import { DraftConversationPage } from './routes/DraftConversationPage'
import { HomePage } from './routes/HomePage'
import { LoginPage } from './routes/LoginPage'

/**
 * L'éditeur de skill, chargé à part.
 *
 * C'est la seule route qui importe `CodeEditor`, donc CodeMirror et son thème : 339 Ko
 * — le premier poste du bundle principal, 16 % à lui seul — pour un écran qu'on
 * n'ouvre qu'en venant éditer un skill. Le bundle principal frôle la limite de
 * précache du service worker (2 Mio), et la dépasser **casse le build** au lieu de le
 * ralentir, avec une erreur qui ne nomme pas la cause.
 *
 * `EditorPane`, l'autre consommateur de `CodeEditor`, est déjà dans le panneau du
 * Travail chargé à part : c'est le même geste, sur la dernière route qui restait.
 */
const SkillEditorPage = lazy(() =>
  import('./routes/SkillEditorPage').then((m) => ({ default: m.SkillEditorPage })),
)

/**
 * Les deux pages du vault arrivent à part.
 *
 * Elles portent l'éditeur de note, donc CodeMirror, sa grammaire markdown et son
 * autocomplétion : trois cents kilooctets qu'une instance sans vault ne téléchargerait
 * jamais, et que le reste de l'application n'utilise pas. Le bundle principal frôlait
 * déjà la limite de précache du service worker — 2 Mio — et les y laisser la faisait
 * dépasser, ce qui **casse le build** au lieu de le ralentir.
 *
 * Même raison et même geste que pour le panneau du Travail, chargé à part lui aussi.
 */
const VaultBrowsePage = lazy(() =>
  import('./routes/VaultBrowsePage').then((m) => ({ default: m.VaultBrowsePage })),
)

/**
 * La visite de première ouverture, chargée à part : elle ne sert qu'une fois par compte,
 * et son code n'a rien à faire dans le paquet principal, qui frôle la limite de précache.
 */
const OnboardingPage = lazy(() =>
  import('./routes/OnboardingPage').then((m) => ({ default: m.OnboardingPage })),
)

/**
 * Les vues qu'on n'ouvre pas au démarrage, chargées à part (#128).
 *
 * Le paquet d'entrée remontait vers la limite de précache du service worker (2 Mio,
 * dont le dépassement **casse le build**) : 91 % au 2026-10-27, un peu plus à chaque
 * carte. On arrive sur l'accueil ou sur une conversation ; le board, les réglages d'un
 * projet, les tâches planifiées, les jalons, le journal, les décisions et les services
 * sont des destinations, et leur code peut attendre qu'on y aille. Chaque morceau reste
 * précaché (`globPatterns`) : la navigation marche hors ligne et n'attend pas le réseau.
 *
 * Restent dans le tronc les layouts, qui portent les onglets et la bande, et les vues
 * d'arrivée : l'accueil, le portefeuille, la vue d'ensemble d'un projet, la conversation.
 */
const NewProjectPage = lazy(() => import('./routes/NewProjectPage').then((m) => ({ default: m.NewProjectPage })))
const LibraryPage = lazy(() => import('./routes/LibraryPage').then((m) => ({ default: m.LibraryPage })))
const ServicesPage = lazy(() => import('./routes/ServicesPage').then((m) => ({ default: m.ServicesPage })))
const ProjectsHomePage = lazy(() => import('./routes/ProjectsHomePage').then((m) => ({ default: m.ProjectsHomePage })))
const ProjectPage = lazy(() => import('./routes/project/ProjectPage').then((m) => ({ default: m.ProjectPage })))
const CardPage = lazy(() => import('./routes/project/CardPage').then((m) => ({ default: m.CardPage })))
const ProjectSettingsView = lazy(() => import('./routes/project/ProjectSettingsView').then((m) => ({ default: m.ProjectSettingsView })))

/** Une vue chargée à part, sans voile d'attente : elle arrive quand son code est là. */
function Deferred({ children }: { children: ReactNode }) {
  return <Suspense fallback={null}>{children}</Suspense>
}

const SettingsDialog = lazy(() =>
  import('./components/settings/SettingsDialog').then((m) => ({ default: m.SettingsDialog })),
)

/**
 * La modale des réglages, chargée à sa première ouverture.
 *
 * Elle importe toutes ses sections — jetons d'API, comptes, abonnements, permissions —
 * pour une modale que la plupart des visites n'ouvrent pas. Une fois chargée, elle reste
 * montée : la fermeture garde son animation, et la réouverture est immédiate.
 */
function SettingsDialogMount() {
  const { open } = useSettingsDialog()
  const [wanted, setWanted] = useState(open)
  if (open && !wanted) setWanted(true)
  if (!wanted) return null
  return (
    <Suspense fallback={null}>
      <SettingsDialog />
    </Suspense>
  )
}

/** Après la visite : la création du premier projet s'il n'y en a aucun, sinon l'accueil. */
function OnboardingExit() {
  const { data: projects } = useProjects()
  if (!projects) return null
  return <Navigate to={projects.length === 0 ? '/projects/new' : '/'} replace />
}

/**
 * `/sessions` (#459) : un seul projet filtré mène à l'onglet Sessions de sa page, sinon la
 * Bibliothèque, avec la recherche (`?q=`). Les autres filtres de l'ancienne page se perdent.
 */
function SessionsRedirect() {
  const [params] = useSearchParams()
  const projects = (params.get('projet') ?? '').split(',').filter((id) => id && id !== 'none')
  if (projects.length === 1) return <Navigate to={`/cartes/${projects[0]}?onglet=sessions`} replace />
  const search = params.get('q')
  return <Navigate to={search ? `/bibliotheque/sessions?${new URLSearchParams({ q: search })}` : '/bibliotheque/sessions'} replace />
}

/**
 * Les anciennes adresses d'un projet (`/p/:id/…`) mènent à sa page (#352) : `to` ajoute
 * l'onglet ou les paramètres ; une page de jalon ou une fiche du board (`?fiche=`) devient
 * la page de sa carte.
 */
function ProjectPageRedirect({ to = '' }: { to?: string }) {
  const { projectId, number } = useParams()
  const [params] = useSearchParams()
  const card = number ?? params.get('fiche')
  return <Navigate to={`/cartes/${projectId}${card ? `/${card}` : to}`} replace />
}

/** L'ancienne adresse d'une note mène à l'onglet Savoir de la Bibliothèque (#474). */
function VaultNoteRedirect() {
  const path = useParams()['*'] ?? ''
  return <Navigate to={path ? noteHref(path) : '/bibliotheque/savoir'} replace />
}

/**
 * Les anciennes adresses des réglages, qui ne sont plus des pages.
 *
 * Elles ont circulé — un favori, un lien dans une phrase d'aide, l'historique du
 * navigateur — et les faire tomber sur l'accueil sans rien ouvrir perdrait le geste.
 * La modale s'ouvre donc sur la section demandée, et l'adresse rend la main : une
 * modale n'a pas d'URL, c'est ce qui la distingue d'une page.
 */
function LegacySettingsRoute() {
  const { section } = useParams()
  const { data: user } = useCurrentUser()
  const { data: instance } = useInstance()
  // Parmi les sections que cette instance montre : une adresse vers une section cachée
  // (les notifications, en bureau) ouvre la modale sur sa section par défaut.
  const legacy = section ? LEGACY_SETTINGS_SECTIONS[section] : undefined
  const wanted = legacy?.section ?? section
  const known = visibleSections(user?.isAdmin, instance?.capabilities).find((entry) => entry.id === wanted)

  useEffect(() => {
    openSettings(known?.id ?? null, legacy?.agent)
  }, [known?.id, legacy?.agent])

  // « projets » n'a jamais été une section : c'était déjà une redirection vers le
  // formulaire de création, et il reste le bon endroit où arriver.
  return <Navigate to={section === 'projets' ? '/projects/new' : '/'} replace />
}

export function App() {
  const { data: user, isPending } = useCurrentUser()
  // Attendu avec la session : les écrans lisent ses capacités sans état intermédiaire.
  const { data: instance, isPending: instancePending } = useInstance()
  // Les réglages du compte décident si la visite est due : attendus aussi, pour ne pas
  // dessiner l'application une fraction de seconde avant de l'ouvrir.
  const { data: settings, isPending: settingsPending } = useUserSettings(Boolean(user))

  // Écran vide plutôt qu'un spinner : la vérification de session est locale et brève,
  // un spinner qui clignote est plus désagréable que rien.
  if (isPending || instancePending || (user && settingsPending)) return null

  const onboarding = (
    <Suspense fallback={null}>
      <OnboardingPage />
    </Suspense>
  )

  if (!user) {
    // Une base sans compte n'a pas de page de connexion à proposer : la visite
    // commence par créer le premier compte, sur n'importe quelle adresse.
    if (instance?.needsSetup && instance.capabilities.passwordAuth) {
      return (
        <BrowserRouter>
          <Routes>
            <Route path="*" element={onboarding} />
          </Routes>
        </BrowserRouter>
      )
    }
    return (
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="*" element={<Navigate to="/login" replace />} />
        </Routes>
      </BrowserRouter>
    )
  }

  // La visite due prend toute la place : rien d'autre à voir tant qu'elle n'est pas
  // finie ou passée, et elle reprend à son étape sur n'importe quel appareil.
  if (settings?.onboarding.pending) {
    return (
      <BrowserRouter>
        <Routes>
          <Route path="/bienvenue" element={onboarding} />
          <Route path="*" element={<Navigate to="/bienvenue" replace />} />
        </Routes>
      </BrowserRouter>
    )
  }

  return (
    <BrowserRouter>
      <AppearanceSync />
      {/* Hors des routes : les réglages s'ouvrent depuis n'importe où — le menu du
          compte, la palette, une phrase d'explication — et ne remplacent pas la vue
          qu'on avait sous les yeux. */}
      <SettingsDialogMount />
      <Routes>
        <Route path="/login" element={<Navigate to="/" replace />} />
        <Route path="/bienvenue" element={<OnboardingExit />} />
        <Route element={<AppShell />}>
          <Route path="/" element={<HomePage />} />
          {/* La création d'un projet : un formulaire plein écran, pas une vue des projets. */}
          <Route path="/projects/new" element={<Deferred><NewProjectPage /></Deferred>} />
          {/* L'ancien portefeuille : ses vues mènent à l'accueil des projets, ses Actions à
              la Bibliothèque. */}
          <Route path="/projects/actions" element={<Navigate to="/bibliotheque/actions" replace />} />
          <Route path="/projects/*" element={<Navigate to="/cartes" replace />} />
          {/* L'accueil des projets et la page d'un projet (#352). */}
          <Route path="/cartes" element={<Deferred><ProjectsHomePage /></Deferred>} />
          <Route path="/cartes/:projectId" element={<Deferred><ProjectPage /></Deferred>} />
          <Route path="/cartes/:projectId/reglages" element={<Deferred><ProjectSettingsView /></Deferred>} />
          <Route path="/cartes/:projectId/:number" element={<Deferred><CardPage /></Deferred>} />
          <Route path="/bibliotheque" element={<Deferred><LibraryPage /></Deferred>} />
          {/* Le reste de l'adresse est la note ouverte de l'onglet Savoir (#474). */}
          <Route path="/bibliotheque/:tab/*" element={<Deferred><LibraryPage /></Deferred>} />
          {/* Les anciennes pages, fondues dans la Bibliothèque. */}
          <Route path="/sessions" element={<SessionsRedirect />} />
          <Route path="/schedules" element={<Navigate to="/bibliotheque/actions" replace />} />
          <Route path="/artifacts" element={<Navigate to="/bibliotheque/artefacts" replace />} />
          {/* Avant la note : « parcourir » ne doit pas être pris pour un chemin de note.
              Pas de voile d'attente : la page arrive quand son code est là, plutôt que
              de faire clignoter un écran vide entre deux notes. */}
          <Route path="/vault/parcourir" element={<Suspense fallback={null}><VaultBrowsePage /></Suspense>} />
          <Route path="/vault/note/*" element={<VaultNoteRedirect />} />
          <Route path="/vault" element={<Navigate to="/bibliotheque/savoir" replace />} />
          <Route path="/services" element={<Deferred><ServicesPage /></Deferred>} />
          {/* Les anciennes vues d'un projet, qui ont circulé : elles mènent à sa page, ou à
              la carte, à l'onglet ou aux paramètres qui les ont reprises. */}
          <Route path="/p/:projectId" element={<ProjectPageRedirect />} />
          <Route path="/p/:projectId/timeline/:number" element={<ProjectPageRedirect />} />
          <Route path="/p/:projectId/actions" element={<ProjectPageRedirect to="?onglet=actions" />} />
          <Route path="/p/:projectId/schedules" element={<ProjectPageRedirect to="?onglet=actions" />} />
          <Route path="/p/:projectId/settings" element={<ProjectPageRedirect to="/reglages" />} />
          <Route path="/p/:projectId/*" element={<ProjectPageRedirect />} />
          {/* Avant l'identifiant : « new » ne doit pas être pris pour une conversation. */}
          <Route path="/p/:projectId/c/new" element={<DraftConversationPage />} />
          <Route path="/p/:projectId/c/:conversationId" element={<ConversationPage />} />
          {/* Les fils libres, hors de tout projet : mêmes pages, sans le segment qui
              nomme un projet qu'ils n'ont pas. */}
          <Route path="/c/new" element={<DraftConversationPage />} />
          <Route path="/c/:conversationId" element={<ConversationPage />} />
          <Route
            path="/skills/:skillId"
            element={
              <Suspense fallback={null}>
                <SkillEditorPage />
              </Suspense>
            }
          />
        </Route>
        <Route path="/settings" element={<LegacySettingsRoute />} />
        <Route path="/settings/:section" element={<LegacySettingsRoute />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </BrowserRouter>
  )
}
