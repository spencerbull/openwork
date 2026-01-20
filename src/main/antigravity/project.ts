import {
    ANTIGRAVITY_HEADERS,
    ANTIGRAVITY_ENDPOINT_FALLBACKS,
    ANTIGRAVITY_LOAD_ENDPOINTS,
} from "./constants";
import { formatRefreshParts, parseRefreshParts, OAuthAuthDetails } from "./auth";

// Simple logger implementation
const log = {
    debug: (msg: string, ...args: any[]) => console.debug(`[Antigravity] ${msg}`, ...args),
    warn: (msg: string, ...args: any[]) => console.warn(`[Antigravity] ${msg}`, ...args),
    error: (msg: string, ...args: any[]) => console.error(`[Antigravity] ${msg}`, ...args),
};

// Cache for project context results
const projectContextResultCache = new Map<string, ProjectContextResult>();
const projectContextPendingCache = new Map<string, Promise<ProjectContextResult>>();

const CODE_ASSIST_METADATA = {
    ideType: "IDE_UNSPECIFIED",
    platform: "PLATFORM_UNSPECIFIED",
    pluginType: "GEMINI",
} as const;

export interface ProjectContextResult {
    auth: OAuthAuthDetails;
    effectiveProjectId: string;
}

interface AntigravityUserTier {
    id?: string;
    isDefault?: boolean;
    userDefinedCloudaicompanionProject?: boolean;
}

interface LoadCodeAssistPayload {
    cloudaicompanionProject?: string | { id?: string };
    currentTier?: {
        id?: string;
    };
    allowedTiers?: AntigravityUserTier[];
}

interface OnboardUserPayload {
    done?: boolean;
    response?: {
        cloudaicompanionProject?: {
            id?: string;
        };
    };
}

// ----------------------------------------------------------------------
// Constants & Defaults
// ----------------------------------------------------------------------

// Fallback ID if everything fails - attempting to use this often triggers the 403
// but it's better than nothing in some legacy cases.
const ANTIGRAVITY_DEFAULT_PROJECT_ID = "rising-fact-p41fc"; // Or "unknown-project"

// ----------------------------------------------------------------------
// Helpers
// ----------------------------------------------------------------------

function buildMetadata(projectId?: string): Record<string, string> {
    const metadata: Record<string, string> = {
        ideType: CODE_ASSIST_METADATA.ideType,
        platform: CODE_ASSIST_METADATA.platform,
        pluginType: CODE_ASSIST_METADATA.pluginType,
    };
    if (projectId) {
        metadata.duetProject = projectId;
    }
    return metadata;
}

function getDefaultTierId(allowedTiers?: AntigravityUserTier[]): string | undefined {
    if (!allowedTiers || allowedTiers.length === 0) {
        return undefined;
    }
    for (const tier of allowedTiers) {
        if (tier?.isDefault) {
            return tier.id;
        }
    }
    return allowedTiers[0]?.id;
}

function wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

function extractManagedProjectId(payload: LoadCodeAssistPayload | null): string | undefined {
    if (!payload) {
        return undefined;
    }
    if (typeof payload.cloudaicompanionProject === "string") {
        return payload.cloudaicompanionProject;
    }
    if (payload.cloudaicompanionProject && typeof payload.cloudaicompanionProject.id === "string") {
        return payload.cloudaicompanionProject.id;
    }
    return undefined;
}

function getCacheKey(auth: OAuthAuthDetails): string | undefined {
    // We use the raw refresh string as key
    const refresh = auth.refresh?.trim();
    return refresh ? refresh : undefined;
}

export function invalidateProjectContextCache(refresh?: string): void {
    if (!refresh) {
        projectContextPendingCache.clear();
        projectContextResultCache.clear();
        return;
    }
    projectContextPendingCache.delete(refresh);
    projectContextResultCache.delete(refresh);
}

// ----------------------------------------------------------------------
// API Interactions
// ----------------------------------------------------------------------

export async function loadManagedProject(
    accessToken: string,
    projectId?: string,
): Promise<LoadCodeAssistPayload | null> {
    const metadata = buildMetadata(projectId);
    const requestBody: Record<string, unknown> = { metadata };

    const loadHeaders: Record<string, string> = {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${accessToken}`,
        ...ANTIGRAVITY_HEADERS, // Includes User-Agent, X-Goog-Api-Client, Client-Metadata
    };

    const loadEndpoints = Array.from(
        new Set<string>([...ANTIGRAVITY_LOAD_ENDPOINTS, ...ANTIGRAVITY_ENDPOINT_FALLBACKS]),
    );

    for (const baseEndpoint of loadEndpoints) {
        try {
            const response = await fetch(
                `${baseEndpoint}/v1internal:loadCodeAssist`,
                {
                    method: "POST",
                    headers: loadHeaders,
                    body: JSON.stringify(requestBody),
                },
            );

            if (!response.ok) {
                continue;
            }

            return (await response.json()) as LoadCodeAssistPayload;
        } catch (error) {
            log.debug("Failed to load managed project", { endpoint: baseEndpoint, error: String(error) });
            continue;
        }
    }

    return null;
}

export async function onboardManagedProject(
    accessToken: string,
    tierId: string,
    projectId?: string,
    attempts = 5, // Reduced from 10 to fail faster
    delayMs = 2000,
): Promise<string | undefined> {
    const metadata = buildMetadata(projectId);
    const requestBody: Record<string, unknown> = {
        tierId,
        metadata,
    };

    for (const baseEndpoint of ANTIGRAVITY_ENDPOINT_FALLBACKS) {
        for (let attempt = 0; attempt < attempts; attempt += 1) {
            try {
                const response = await fetch(
                    `${baseEndpoint}/v1internal:onboardUser`,
                    {
                        method: "POST",
                        headers: {
                            "Content-Type": "application/json",
                            "Authorization": `Bearer ${accessToken}`,
                            ...ANTIGRAVITY_HEADERS,
                        },
                        body: JSON.stringify(requestBody),
                    },
                );

                if (!response.ok) {
                    break;
                }

                const payload = (await response.json()) as OnboardUserPayload;
                const managedProjectId = payload.response?.cloudaicompanionProject?.id;
                if (payload.done && managedProjectId) {
                    return managedProjectId;
                }
                if (payload.done && projectId) {
                    return projectId;
                }
            } catch (error) {
                log.debug("Failed to onboard managed project", { endpoint: baseEndpoint, error: String(error) });
                break;
            }

            await wait(delayMs);
        }
    }

    return undefined;
}

// ----------------------------------------------------------------------
// Main Resolver Logic
// ----------------------------------------------------------------------

export async function ensureProjectContext(auth: OAuthAuthDetails): Promise<ProjectContextResult> {
    const accessToken = auth.access;
    if (!accessToken) {
        return { auth, effectiveProjectId: "" };
    }

    const cacheKey = getCacheKey(auth);
    if (cacheKey) {
        const cached = projectContextResultCache.get(cacheKey);
        if (cached) {
            return cached;
        }
        const pending = projectContextPendingCache.get(cacheKey);
        if (pending) {
            return pending;
        }
    }

    const resolveContext = async (): Promise<ProjectContextResult> => {
        const parts = parseRefreshParts(auth.refresh);
        if (parts.managedProjectId) {
            return { auth, effectiveProjectId: parts.managedProjectId };
        }

        const fallbackProjectId = ANTIGRAVITY_DEFAULT_PROJECT_ID;

        const persistManagedProject = async (managedProjectId: string): Promise<ProjectContextResult> => {
            const updatedAuth: OAuthAuthDetails = {
                ...auth,
                refresh: formatRefreshParts({
                    refreshToken: parts.refreshToken,
                    projectId: parts.projectId,
                    managedProjectId,
                }),
            };
            return { auth: updatedAuth, effectiveProjectId: managedProjectId };
        };

        // 1. Try to load existing managed project
        const loadPayload = await loadManagedProject(accessToken, parts.projectId ?? fallbackProjectId);
        const resolvedManagedProjectId = extractManagedProjectId(loadPayload);

        if (resolvedManagedProjectId) {
            log.debug("Found existing managed project", resolvedManagedProjectId);
            return persistManagedProject(resolvedManagedProjectId);
        }

        // 2. Not found? Provision one via Onboarding (FREE tier)
        const tierId = getDefaultTierId(loadPayload?.allowedTiers) ?? "FREE";
        log.debug("Auto-provisioning managed project", { tierId, projectId: parts.projectId });

        const provisionedProjectId = await onboardManagedProject(
            accessToken,
            tierId,
            parts.projectId,
        );

        if (provisionedProjectId) {
            log.debug("Successfully provisioned managed project", provisionedProjectId);
            return persistManagedProject(provisionedProjectId);
        }

        log.warn("Failed to provision managed project. Using fallback or existing ID.");

        if (parts.projectId) {
            // Even if onboarding failed, if we have a project ID from the refresh token, try to use it?
            // Actually reference logic falls back to parts.projectId if present.
            log.warn("Falling back to existing project ID from token parts:", parts.projectId);
            return { auth, effectiveProjectId: parts.projectId };
        }

        log.warn("Using HARD FALLBACK project ID:", fallbackProjectId);
        return { auth, effectiveProjectId: fallbackProjectId };
    };

    if (!cacheKey) {
        return resolveContext();
    }

    const promise = resolveContext()
        .then((result) => {
            const nextKey = getCacheKey(result.auth) ?? cacheKey;
            projectContextPendingCache.delete(cacheKey);
            projectContextResultCache.set(nextKey, result);
            // If the key changed (token rotated), clear old cache
            if (nextKey !== cacheKey) {
                projectContextResultCache.delete(cacheKey);
            }
            return result;
        })
        .catch((error) => {
            projectContextPendingCache.delete(cacheKey);
            throw error;
        });

    projectContextPendingCache.set(cacheKey, promise);
    return promise;
}
