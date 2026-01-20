/// <reference types="vite/client" />

declare const __APP_VERSION__: string

interface Window {
    electron: any
    api: {
        auth: {
            loginAntigravity: () => Promise<{ success: boolean; email?: string; error?: string }>
            getAntigravityToken: () => Promise<{ email: string; project_id: string; expires_at?: number } | null>
            logoutAntigravity: () => Promise<{ success: boolean }>
        }
        models: any
        threads: any
        agent: any
        workspace: any
    }
}
