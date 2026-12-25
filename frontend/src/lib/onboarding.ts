const STORAGE_PREFIX = 'devops_agent_v2_onboarding_v1:';

export interface LocalOnboardingPrefs {
  dismissed: boolean;
  visitedCapabilities: boolean;
  visitedWorkspace: boolean;
}

const DEFAULT_PREFS: LocalOnboardingPrefs = {
  dismissed: false,
  visitedCapabilities: false,
  visitedWorkspace: false,
};

function keyFor(username?: string | null): string {
  return `${STORAGE_PREFIX}${(username || 'anonymous').trim().toLowerCase()}`;
}

export function loadOnboardingPrefs(username?: string | null): LocalOnboardingPrefs {
  try {
    const raw = window.localStorage.getItem(keyFor(username));
    if (!raw) return { ...DEFAULT_PREFS };
    const parsed = JSON.parse(raw) as Partial<LocalOnboardingPrefs>;
    return {
      dismissed: Boolean(parsed.dismissed),
      visitedCapabilities: Boolean(parsed.visitedCapabilities),
      visitedWorkspace: Boolean(parsed.visitedWorkspace),
    };
  } catch {
    return { ...DEFAULT_PREFS };
  }
}

export function patchOnboardingPrefs(
  username: string | null | undefined,
  patch: Partial<LocalOnboardingPrefs>,
): LocalOnboardingPrefs {
  const next = { ...loadOnboardingPrefs(username), ...patch };
  try {
    window.localStorage.setItem(keyFor(username), JSON.stringify(next));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
  return next;
}
