
import { IpcMain } from "electron"
import { authorizeAntigravity } from "../antigravity/auth"
import { saveAntigravityToken, getAntigravityToken, deleteApiKey } from "../storage"

export function registerAuthHandlers(ipcMain: IpcMain): void {
    // Login with Antigravity (Google OAuth)
    ipcMain.handle("auth:loginAntigravity", async () => {
        try {
            const result = await authorizeAntigravity()
            saveAntigravityToken(result)
            return { success: true, email: result.email }
        } catch (e) {
            console.error("Antigravity login failed:", e)
            return { success: false, error: e instanceof Error ? e.message : String(e) }
        }
    })

    // Get current Antigravity token info
    ipcMain.handle("auth:getAntigravityToken", async () => {
        const token = getAntigravityToken()
        if (!token) return null
        return {
            email: token.email,
            project_id: token.project_id,
            expires_at: token.expires_at
        }
    })

    // Logout (delete token)
    ipcMain.handle("auth:logoutAntigravity", async () => {
        deleteApiKey("antigravity")
        return { success: true }
    })
}
