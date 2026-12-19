/**
 * Fork: hosts on which OneCLI's app connections can inject a credential, taken
 * from `apps/gateway/src/apps.rs` of OneCLI 1.45.0 (commit
 * 84ccaf74ce6350f8925675457b48272c29f32c1a, the version `gateway-compat/
 * onecli-summary/upstream.json` pins). OneCLI's API lists apps by id but not
 * their hosts, so research mode reads them from here.
 *
 * Regenerate when OneCLI is upgraded (FORK-README "Egress filter in front of
 * OneCLI"). Until then an app id missing from ONECLI_APP_IDS makes
 * `onecliCredentialScope` count every host as credentialed, so a stale list
 * closes research mode instead of opening credentialed hosts to it.
 */
export const ONECLI_APP_IDS: readonly string[] = [
  'aws',
  'cloudflare',
  'confluence',
  'docker',
  'dropbox',
  'flyio',
  'github',
  'github-app',
  'gitlab',
  'gmail',
  'google-admin',
  'google-analytics',
  'google-calendar',
  'google-chat',
  'google-classroom',
  'google-contacts',
  'google-docs',
  'google-drive',
  'google-forms',
  'google-meet',
  'google-photos',
  'google-search-console',
  'google-sheets',
  'google-slides',
  'google-tasks',
  'jfrog-artifactory',
  'jira',
  'linkedin',
  'monday',
  'mongodb-atlas',
  'notion',
  'resend',
  'supabase',
  'todoist',
  'trello',
  'vercel',
  'vertex-ai',
  'youtube',
];

/** Exact hosts. */
export const ONECLI_APP_HOSTS: readonly string[] = [
  'admin.googleapis.com',
  'analyticsdata.googleapis.com',
  'api.atlassian.com',
  'api.cloudflare.com',
  'api.dropboxapi.com',
  'api.fly.io',
  'api.github.com',
  'api.linkedin.com',
  'api.machines.dev',
  'api.monday.com',
  'api.notion.com',
  'api.resend.com',
  'api.supabase.com',
  'api.todoist.com',
  'api.trello.com',
  'api.vercel.com',
  'chat.googleapis.com',
  'classroom.googleapis.com',
  'cloud.mongodb.com',
  'content.dropboxapi.com',
  'docs.googleapis.com',
  'forms.googleapis.com',
  'github.com',
  'gitlab.com',
  'gmail.googleapis.com',
  'hub.docker.com',
  'meet.googleapis.com',
  'oauth2.googleapis.com',
  'people.googleapis.com',
  'photoslibrary.googleapis.com',
  'raw.githubusercontent.com',
  'searchconsole.googleapis.com',
  'sheets.googleapis.com',
  'slides.googleapis.com',
  'tasks.googleapis.com',
  'www.googleapis.com',
];

/** Host suffixes (`HostPattern::Suffix`): the host ends with one of these. */
export const ONECLI_APP_HOST_SUFFIXES: readonly string[] = [
  '-aiplatform.googleapis.com',
  '.amazonaws.com',
  '.api.aws',
  '.jfrog.io',
];
