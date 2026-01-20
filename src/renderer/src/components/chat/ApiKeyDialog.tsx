import { useState, useEffect } from "react"
import { Eye, EyeOff, Loader2, Trash2 } from "lucide-react"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle
} from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { useAppStore } from "@/lib/store"
import type { Provider } from "@/types"

interface ApiKeyDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  provider: Provider | null
}

const PROVIDER_INFO: Record<string, { placeholder: string; envVar: string }> = {
  anthropic: { placeholder: "sk-ant-...", envVar: "ANTHROPIC_API_KEY" },
  openai: { placeholder: "sk-...", envVar: "OPENAI_API_KEY" },
  google: { placeholder: "AIza...", envVar: "GOOGLE_API_KEY" }
}

export function ApiKeyDialog({
  open,
  onOpenChange,
  provider
}: ApiKeyDialogProps): React.JSX.Element | null {
  const [apiKey, setApiKey] = useState("")
  const [showKey, setShowKey] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [hasExistingKey, setHasExistingKey] = useState(false)

  const { setApiKey: saveApiKey, deleteApiKey, loadProviders } = useAppStore()
  const [email, setEmail] = useState<string | null>(null)

  // Check if there's an existing key when dialog opens
  useEffect(() => {
    if (open && provider) {
      setHasExistingKey(provider.hasApiKey)
      setApiKey("")
      setShowKey(false)

      if (provider.id === "antigravity" && provider.hasApiKey) {
        window.api.auth.getAntigravityToken().then(token => {
          if (token) setEmail(token.email)
        })
      }
    }
  }, [open, provider])

  if (!provider) return null

  const info = PROVIDER_INFO[provider.id] || { placeholder: "...", envVar: "" }

  async function handleSave(): Promise<void> {
    if (!apiKey.trim()) return
    if (!provider) return

    console.log("[ApiKeyDialog] Saving API key for provider:", provider.id)
    setSaving(true)
    try {
      await saveApiKey(provider.id, apiKey.trim())
      console.log("[ApiKeyDialog] API key saved successfully")
      onOpenChange(false)
    } catch (e) {
      console.error("[ApiKeyDialog] Failed to save API key:", e)
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete(): Promise<void> {
    if (!provider) return
    setDeleting(true)
    try {
      if (provider.id === "antigravity") {
        await window.api.auth.logoutAntigravity()
      } else {
        await deleteApiKey(provider.id)
      }
      // Reload providers to ensure UI updates
      await loadProviders()
      onOpenChange(false)
    } catch (e) {
      console.error("Failed to delete API key:", e)
    } finally {
      setDeleting(false)
    }
  }

  async function handleAntigravityLogin(): Promise<void> {
    setSaving(true)
    try {
      const result = await window.api.auth.loginAntigravity()
      if (result.success) {
        await loadProviders()
        onOpenChange(false)
      } else {
        console.error("Login failed:", result.error)
      }
    } catch (e) {
      console.error("Login exception:", e)
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-[400px]">
        <DialogHeader>
          <DialogTitle>
            {hasExistingKey ? `Update ${provider.name} API Key` : `Add ${provider.name} API Key`}
          </DialogTitle>
          <DialogDescription>
            {hasExistingKey
              ? "Enter a new API key to replace the existing one, or remove it."
              : `Enter your ${provider.name} API key to use their models.`}
          </DialogDescription>
        </DialogHeader>

        {provider.id === "antigravity" ? (
          <div className="py-4 flex flex-col items-center gap-4">
            {hasExistingKey ? (
              <div className="text-center">
                <p className="text-sm text-foreground mb-2">Logged in as:</p>
                <div className="font-mono bg-muted px-3 py-1 rounded text-sm mb-4">
                  {email || "Loading..."}
                </div>
              </div>
            ) : (
              <div className="text-center text-sm text-muted-foreground mb-2">
                Click below to open Google Login in your browser.
              </div>
            )}

            {!hasExistingKey && (
              <Button onClick={handleAntigravityLogin} disabled={saving} className="w-full">
                {saving ? <Loader2 className="size-4 animate-spin mr-2" /> : null}
                Login with Antigravity
              </Button>
            )}
          </div>
        ) : (
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <div className="relative">
                <Input
                  type={showKey ? "text" : "password"}
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  placeholder={hasExistingKey ? "••••••••••••••••" : info.placeholder}
                  className="pr-10"
                  autoFocus
                />
                <button
                  type="button"
                  onClick={() => setShowKey(!showKey)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors"
                >
                  {showKey ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                </button>
              </div>
              <p className="text-xs text-muted-foreground">
                Environment variable: <code className="text-foreground">{info.envVar}</code>
              </p>
            </div>
          </div>
        )}

        <div className="flex justify-between">
          {hasExistingKey ? (
            <Button
              type="button"
              variant="destructive"
              size="sm"
              onClick={handleDelete}
              disabled={deleting || saving}
            >
              {deleting ? (
                <Loader2 className="size-4 animate-spin mr-2" />
              ) : (
                <Trash2 className="size-4 mr-2" />
              )}
              {provider.id === "antigravity" ? "Logout" : "Remove Key"}
            </Button>
          ) : (
            <div />
          )}

          {provider.id !== "antigravity" && (
            <div className="flex gap-2">
              <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
                Cancel
              </Button>
              <Button type="button" onClick={handleSave} disabled={!apiKey.trim() || saving}>
                {saving ? <Loader2 className="size-4 animate-spin" /> : "Save"}
              </Button>
            </div>
          )}

          {provider.id === "antigravity" && hasExistingKey && (
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Close
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
