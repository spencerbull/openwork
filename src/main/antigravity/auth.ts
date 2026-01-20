
import { shell } from 'electron'
import * as http from 'http'
import { URL } from 'url'
import { generatePKCE } from './pkce'
import {
    ANTIGRAVITY_CLIENT_ID,
    ANTIGRAVITY_CLIENT_SECRET,
    ANTIGRAVITY_REDIRECT_URI,
    ANTIGRAVITY_SCOPES,
    ANTIGRAVITY_HEADERS,
    ANTIGRAVITY_LOAD_ENDPOINTS,
    ANTIGRAVITY_ENDPOINT_FALLBACKS
} from './constants'
import { ensureProjectContext } from './project'

interface AntigravityAuthState {
    verifier: string
    projectId: string
}

function encodeState(payload: AntigravityAuthState): string {
    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeState(state: string): AntigravityAuthState {
    const normalized = state.replace(/-/g, '+').replace(/_/g, '/')
    const padded = normalized.padEnd(normalized.length + ((4 - normalized.length % 4) % 4), '=')
    const json = Buffer.from(padded, 'base64').toString('utf8')
    return JSON.parse(json)
}

// Ported types from reference
export interface AuthDetails {
    type: "oauth";
}

export interface OAuthAuthDetails extends AuthDetails {
    refresh: string;
    access?: string;
    expires?: number;
    email?: string;
}

export interface RefreshParts {
    refreshToken: string;
    projectId?: string;
    managedProjectId?: string;
}

// Helpers for token format: refreshToken|projectId|managedProjectId
export function parseRefreshParts(refresh: string): RefreshParts {
    const [refreshToken = "", projectId = "", managedProjectId = ""] = (refresh ?? "").split("|");
    return {
        refreshToken,
        projectId: projectId || undefined,
        managedProjectId: managedProjectId || undefined,
    };
}

export function formatRefreshParts(parts: RefreshParts): string {
    const projectSegment = parts.projectId ?? "";
    const base = `${parts.refreshToken}|${projectSegment}`;
    return parts.managedProjectId ? `${base}|${parts.managedProjectId}` : base;
}

export interface AntigravityTokenExchangeResult {
    access_token: string;
    refresh_token: string;
    expires_in: number;
    project_id: string; // This is the EFFECTIVE project ID (managed)
    email?: string;
}

export async function authorizeAntigravity(): Promise<AntigravityTokenExchangeResult> {
    const { verifier, challenge } = generatePKCE()

    const state = encodeState({ verifier, projectId: "" })

    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth")
    url.searchParams.set("client_id", ANTIGRAVITY_CLIENT_ID)
    url.searchParams.set("response_type", "code")
    url.searchParams.set("redirect_uri", ANTIGRAVITY_REDIRECT_URI)
    url.searchParams.set("scope", ANTIGRAVITY_SCOPES.join(" "))
    url.searchParams.set("code_challenge", challenge)
    url.searchParams.set("code_challenge_method", "S256")
    url.searchParams.set("state", state)
    url.searchParams.set("access_type", "offline")
    url.searchParams.set("prompt", "consent")

    console.log("[Antigravity] Opening auth URL:", url.toString())
    await shell.openExternal(url.toString())

    // Start local server to listen for callback
    return new Promise((resolve, reject) => {
        const server = http.createServer(async (req, res) => {
            try {
                const reqUrl = new URL(req.url || '/', `http://${req.headers.host}`)
                if (reqUrl.pathname === '/oauth-callback') {
                    const code = reqUrl.searchParams.get('code')
                    const returnedState = reqUrl.searchParams.get('state')
                    const error = reqUrl.searchParams.get('error')

                    if (error) {
                        res.end('Authentication failed. You can close this window.')
                        reject(new Error(`Auth failed: ${error}`))
                        server.close()
                        return
                    }

                    if (code && returnedState) {
                        res.end('Authentication successful! You can close this window.')

                        try {
                            const result = await exchangeCode(code, returnedState)
                            resolve(result)
                        } catch (e) {
                            reject(e)
                        } finally {
                            server.close()
                        }
                    }
                }
            } catch (e) {
                console.error(e)
                res.end('Error handling callback')
            }
        })

        const port = 51121
        server.listen(port, () => {
            console.log(`[Antigravity] Listening on port ${port}`)
        })

        server.on('error', (err) => {
            reject(err)
        })

        // Safety timeout
        setTimeout(() => {
            server.close()
            reject(new Error("Timeout waiting for OAuth callback"))
        }, 300000) // 5 minutes
    })
}

async function exchangeCode(code: string, state: string): Promise<AntigravityTokenExchangeResult> {
    const { verifier, projectId } = decodeState(state)

    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
            client_id: ANTIGRAVITY_CLIENT_ID,
            client_secret: ANTIGRAVITY_CLIENT_SECRET,
            code,
            grant_type: "authorization_code",
            redirect_uri: ANTIGRAVITY_REDIRECT_URI,
            code_verifier: verifier,
        }),
    })

    if (!tokenResponse.ok) {
        throw new Error(`Token exchange failed: ${await tokenResponse.text()}`)
    }

    const tokenData = await tokenResponse.json()
    const refreshToken = tokenData.refresh_token as string;

    // Construct initial auth details
    const initialAuth: OAuthAuthDetails = {
        type: "oauth",
        refresh: formatRefreshParts({ refreshToken, projectId }),
        access: tokenData.access_token,
        expires: Date.now() + (tokenData.expires_in * 1000),
    };

    console.log("[Antigravity] Resolving project context (onboarding)...");

    // This is the key part: provision the managed project
    const context = await ensureProjectContext(initialAuth);

    // Get user info
    const userInfoResponse = await fetch(
        "https://www.googleapis.com/oauth2/v1/userinfo?alt=json",
        { headers: { Authorization: `Bearer ${context.auth.access}` } }
    )
    const userInfo = userInfoResponse.ok ? await userInfoResponse.json() : {}

    return {
        access_token: context.auth.access!,
        refresh_token: context.auth.refresh, // This is now the PACKED refresh string
        expires_in: tokenData.expires_in,
        project_id: context.effectiveProjectId,
        email: userInfo.email
    }
}

// Kept for simple backwards compatibility, but unnecessary with ensureProjectContext
async function fetchProjectID(accessToken: string): Promise<string> {
    return "";
}

export async function refreshAccessToken(packedRefreshToken: string): Promise<AntigravityTokenExchangeResult> {
    const parts = parseRefreshParts(packedRefreshToken);

    // Use the raw refresh token for the Google API call
    const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
            client_id: ANTIGRAVITY_CLIENT_ID,
            client_secret: ANTIGRAVITY_CLIENT_SECRET,
            refresh_token: parts.refreshToken,
            grant_type: "refresh_token",
        }),
    })

    if (!response.ok) {
        throw new Error(`Token refresh failed: ${await response.text()}`)
    }

    const tokenData = await response.json()

    // Reconstruct auth context to re-validate project if needed
    const currentAuth: OAuthAuthDetails = {
        type: "oauth",
        refresh: packedRefreshToken, // Keep the structure
        access: tokenData.access_token,
        expires: Date.now() + (tokenData.expires_in * 1000)
    };

    // Ensure we still have a valid project ID (might re-provision if managed ID was lost/revoked)
    const context = await ensureProjectContext(currentAuth);

    // Get email again (optional)
    const userInfoResponse = await fetch(
        "https://www.googleapis.com/oauth2/v1/userinfo?alt=json",
        { headers: { Authorization: `Bearer ${context.auth.access}` } }
    )
    const userInfo = userInfoResponse.ok ? await userInfoResponse.json() : {}

    return {
        access_token: context.auth.access!,
        refresh_token: context.auth.refresh, // Potentially updated packed string
        expires_in: tokenData.expires_in,
        project_id: context.effectiveProjectId,
        email: userInfo.email
    }
}
