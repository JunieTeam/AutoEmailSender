import { FindPage } from "./pages/find";
import { findSearch } from "./pages/find-search";
import { createBrowserHistory, parseHref } from "@tanstack/history";
import { createRootRoute, createRoute, createRouter, lazyRouteComponent, redirect } from "@tanstack/react-router";
import { callQuery } from "./api/query";
import { queryClient } from "./query-client";
import { TasksPage, TaskReviewPage, tasksSearch, taskSearch } from "./pages/tasks";
import { ConversationsPage, conversationSearch } from "./pages/conversations";
import { Shell, MorePage } from "./components/shell";
import { BackgroundPage } from "./pages/background";
import { RouteError } from "./components/route-error";
import { Loading } from "./components/loading";
import { MentorPage } from "./pages/mentor";
import { MentorsPage, mentorSearch, type MentorSearch } from "./pages/mentors";
import { MailboxesSection } from "./pages/mailboxes";
import { ModelsSection } from "./pages/models";
import { MaterialsSection } from "./pages/materials";
import { ProfileSection } from "./pages/profile";
import { TemplatesSection } from "./pages/templates";
import { LetterStyleSection } from "./pages/letter-style";
import {
  AboutSection,
  AppearanceSection,
  BackgroundSection,
  ChecksSection,
  NotificationsSection,
  ReplyProcessingSection,
  SettingsPage,
} from "./pages/settings";
import { TrashPage, trashSearch } from "./pages/trash";
import { AccountSection } from "./pages/account";
import { RemoteSection } from "./pages/agent";
import { BackupSection } from "./pages/backup";
import { desktop, loaded } from "./host";
import { TrackingSection } from "./pages/tracking";
import { WelcomePage } from "./pages/welcome";
import { statsSearch } from "./pages/stats-search";

const rootRoute = createRootRoute({ component: Shell });

// The mentor list is the home page. It lives under /mentors so that its navigation entry stays
// current on a mentor's page. Until the first-run guide is over, the app opens on it instead.
const homeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/",
  beforeLoad: async () => {
    const profile = await queryClient.ensureQueryData(callQuery("getProfile"));
    throw redirect({ to: profile.onboarded ? "/mentors" : "/welcome" });
  },
});

const welcomeRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "welcome",
  component: WelcomePage,
});

const mentorsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "mentors",
  validateSearch: mentorSearch,
  component: MentorsPage,
});

// A fixed path, so it wins over a mentor's id.
const trashRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "mentors/trash",
  validateSearch: trashSearch,
  component: TrashPage,
});

const mentorRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "mentors/$mentorId",
  params: {
    parse: ({ mentorId }) => ({ mentorId: Number(mentorId) }),
    stringify: ({ mentorId }) => ({ mentorId: String(mentorId) }),
  },
  component: MentorPage,
});

const conversationsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "conversations",
  validateSearch: conversationSearch,
  component: ConversationsPage,
});

const findRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "find",
  validateSearch: findSearch,
  component: FindPage,
});
const statsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "stats",
  validateSearch: statsSearch,
  // Loaded on first visit: the chart library is the bulk of it and nothing else needs it.
  component: lazyRouteComponent(() => loaded(import("./pages/stats")), "StatsPage"),
  pendingComponent: Loading,
});
const moreRoute = createRoute({ getParentRoute: () => rootRoute, path: "more", component: MorePage });
const backgroundPageRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "background",
  component: BackgroundPage,
});
const tasksRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "tasks",
  validateSearch: tasksSearch,
  component: TasksPage,
});
const taskRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "tasks/$id",
  params: { parse: ({ id }) => ({ id: Number(id) }), stringify: ({ id }) => ({ id: String(id) }) },
  validateSearch: taskSearch,
  component: TaskReviewPage,
});

const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "settings",
  component: SettingsPage,
});

// The bare /settings: the group list on a phone; SettingsPage moves a wider window on to a section.
const settingsHomeRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "/",
});

const profileRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "profile",
  component: ProfileSection,
});

const materialsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "materials",
  component: MaterialsSection,
});

const templatesRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "templates",
  component: TemplatesSection,
});

const letterStyleRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "letter-style",
  component: LetterStyleSection,
});

const mailboxesRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "mailboxes",
  component: MailboxesSection,
});

const checksRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "checks",
  component: ChecksSection,
});

const modelsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "models",
  component: ModelsSection,
});

const repliesRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "replies",
  component: ReplyProcessingSection,
});

const trackingRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "tracking",
  component: TrackingSection,
});

const appearanceRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "appearance",
  component: AppearanceSection,
});

const notificationsRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "notifications",
  component: NotificationsSection,
});

const backgroundRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "background",
  component: BackgroundSection,
});

const backupRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "backup",
  component: BackupSection,
});

const remoteRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "remote",
  component: RemoteSection,
});

const accountRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "account",
  component: AccountSection,
});

const aboutRoute = createRoute({
  getParentRoute: () => settingsRoute,
  path: "about",
  component: AboutSection,
});

// Hash URLs: the app is served as static files, which have nothing at deep paths.
export const router = createRouter({
  routeTree: rootRoute.addChildren([
    homeRoute,
    welcomeRoute,
    mentorsRoute,
    trashRoute,
    mentorRoute,
    conversationsRoute,
    moreRoute,
    backgroundPageRoute,
    statsRoute,
    findRoute,
    tasksRoute,
    taskRoute,
    settingsRoute.addChildren([
      settingsHomeRoute,
      profileRoute,
      materialsRoute,
      templatesRoute,
      letterStyleRoute,
      mailboxesRoute,
      checksRoute,
      modelsRoute,
      repliesRoute,
      trackingRoute,
      appearanceRoute,
      notificationsRoute,
      backupRoute,
      // Settings of the computer, which a phone has no page for.
      ...(desktop ? [backgroundRoute, remoteRoute] : []),
      accountRoute,
      aboutRoute,
    ]),
  ]),
  // The page and its search are all after the "#". `createHashHistory` would read the address's own
  // query into them too, which on a phone names the computer (docs/development.md#手机远程).
  history: createBrowserHistory({
    parseLocation: () => parseHref(location.hash.slice(1) || "/", window.history.state),
    createHref: (href) => `${location.pathname}${location.search}#${href}`,
  }),
  defaultErrorComponent: RouteError,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
  interface HistoryState {
    /** Set when the sidebar returns to a page as it was left (docs/ui.md#通用). */
    returning?: boolean;
    /** On the steps of open dialogs (back.tsx's `LayerSteps`): how many are open on the page. */
    layers?: number;
    /** In a narrow window, a mentor's profile in place of the correspondence: a step of its own. */
    profile?: boolean;
    /** A mentor opened from the mentor list, whose neighbours there are a key away (docs/ui.md#通用). */
    list?: MentorSearch;
  }
}
