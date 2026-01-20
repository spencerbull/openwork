import { BaseChatModel, BaseChatModelParams } from "@langchain/core/language_models/chat_models";
import { AIMessage, BaseMessage } from "@langchain/core/messages";
import { ChatResult } from "@langchain/core/outputs";
import { Runnable, RunnableBinding } from "@langchain/core/runnables";
import { CallbackManagerForLLMRun } from "@langchain/core/callbacks/manager";
import { getAntigravityToken } from "../storage";
import { ANTIGRAVITY_ENDPOINT, ANTIGRAVITY_HEADERS } from "../antigravity/constants";
import * as crypto from "node:crypto";

export interface ChatAntigravityInput extends BaseChatModelParams {
    model: string;
}

export class ChatAntigravity extends BaseChatModel {
    modelName: string;

    constructor(fields: ChatAntigravityInput) {
        super(fields);
        this.modelName = fields.model;
        console.log("[Antigravity] Initialized ChatAntigravity with model:", this.modelName);
    }

    bindTools(tools: any[], kwargs?: any): any {
        return new RunnableBinding({
            bound: this,
            kwargs: { tools, ...kwargs },
            config: {}
        });
    }

    // Alias for potential internal checks
    bind_tools(tools: any[], kwargs?: any): any {
        return this.bindTools(tools, kwargs);
    }

    _llmType() {
        return "antigravity";
    }

    async _generate(
        messages: BaseMessage[],
        options: this["ParsedCallOptions"],
        runManager?: CallbackManagerForLLMRun
    ): Promise<ChatResult> {
        let token = getAntigravityToken();
        if (!token) {
            throw new Error("Antigravity token not found. Please login.");
        }

        // Separate system message and chat messages
        const systemMessage = messages.find(m => m._getType() === "system");
        const chatMessages = messages.filter(m => m._getType() !== "system");

        // Basic message conversion
        const contents = chatMessages.map(m => {
            const role = m._getType() === "human" ? "user" : (m._getType() === "ai" ? "model" : "user");

            // Handle tool calls in user messages (tool results)
            if (m._getType() === "tool") {
                // In Antigravity/Gemini (and Claude via Antigravity), tool results are often part of 'user' role but with 'functionResponse' part
                // LangChain 'ToolMessage' has 'tool_call_id' and 'content'
                const toolMessage = m as any;
                return {
                    role: "user",
                    parts: [{
                        functionResponse: {
                            name: toolMessage.name || "tool", // We might need to track tool names if not present
                            response: {
                                name: toolMessage.name || "tool",
                                content: m.content
                            },
                            // Try to use ID if available, though Antigravity often relies on order/name
                            id: toolMessage.tool_call_id
                        }
                    }]
                };
            }

            let parts: any[] = [];
            if (typeof m.content === "string") {
                if (m.content) parts.push({ text: m.content });
            } else if (Array.isArray(m.content)) {
                // Handle complex content (e.g. tool calls from AI previously, or multimodal)
                // For now assuming strings
                parts.push({ text: m.content.map(c => (typeof c === "string" ? c : JSON.stringify(c))).join("\n") });
            }

            // If it's an AI message with tool calls, we need to format them as functionCall parts
            if (m._getType() === "ai") {
                const aiMsg = m as AIMessage;
                if (aiMsg.tool_calls && aiMsg.tool_calls.length > 0) {
                    aiMsg.tool_calls.forEach(tc => {
                        parts.push({
                            functionCall: {
                                name: tc.name,
                                args: tc.args,
                            }
                        });
                    });
                }
            }

            if (parts.length === 0) parts.push({ text: "" }); // detailed empty part

            return {
                role,
                parts
            };
        });

        // Strip prefix and resolve model name
        let apiModelName = this.modelName.replace(/^antigravity-/, "");

        // Prepare Generation Config with Thinking
        const generationConfig: any = {
            temperature: 0.7
        };

        // Logic for Thinking Config
        if (apiModelName.includes("claude") && apiModelName.includes("thinking")) {
            generationConfig.thinkingConfig = {
                include_thoughts: true,
                thinking_budget: 16384 // Default to medium budget
            };
            // Claude thinking requires max_output_tokens to be set higher
            generationConfig.max_output_tokens = 64000;
        } else if (apiModelName.includes("gemini-3")) {
            // Gemini 3 models support thinkingLevel
            generationConfig.thinkingConfig = {
                includeThoughts: true,
                thinkingLevel: "high" // Default to high for coding tasks
            };
        }

        // Use the provisioned managed project ID from token
        const projectId = token.project_id;

        console.log("[Antigravity] Using provisioned project ID:", projectId);

        // Fix: Use internal API format which does NOT include model in the path
        const url = `${ANTIGRAVITY_ENDPOINT}/v1internal:generateContent`;

        // Handle contents - prepending system instruction if present
        let finalContents = contents;
        if (systemMessage) {
            const systemText = systemMessage.content as string;
            // Prepend system instruction to the first user message
            // This is more robust than using the 'systemInstruction' field which is notoriously flaky on internal endpoints
            if (finalContents.length > 0 && finalContents[0].role === 'user') {
                const firstPart = finalContents[0].parts[0];
                if (firstPart && firstPart.text) {
                    firstPart.text = `${systemText}\n\n${firstPart.text}`;
                } else {
                    // Provide fallback if first part isn't text
                    finalContents = [
                        { role: 'user', parts: [{ text: systemText }] },
                        ...finalContents
                    ];
                }
            } else {
                // If first message isn't user (e.g. model), prepend a new user message
                finalContents = [
                    { role: 'user', parts: [{ text: systemText }] },
                    ...finalContents
                ];
            }
        }

        const requestPayload: any = {
            contents: finalContents,
            generationConfig
        };

        // Explicitly Remove systemInstruction field to avoid 400 errors
        // requestPayload.systemInstruction = ...

        // Token is already retrieved at start of method as 'token'

        // Debug log for token status
        const now = Date.now();
        const expiresAt = token.expires_at || 0;
        const timeUntilExpiry = (expiresAt - now) / 1000;
        console.log(`[Antigravity] Token check: Expiry in ${timeUntilExpiry.toFixed(0)}s`);

        if (timeUntilExpiry < 300) { // Refresh if less than 5 minutes remaining
            console.log("[Antigravity] Token expired or expiring soon, refreshing...");
            try {
                const { refreshAccessToken } = await import("../antigravity/auth");
                const { saveAntigravityToken } = await import("../storage");
                const newToken = await refreshAccessToken(token.refresh_token);
                saveAntigravityToken(newToken);
                token = newToken as any; // Update local reference
                console.log("[Antigravity] Token refreshed successfully");
            } catch (e) {
                console.error("[Antigravity] Failed to refresh token:", e);
                // Proceed with old token or throw? Let's throw to be clear
                throw new Error("Authentication failed: Token expired and refresh failed.");
            }
        }
        const tools = (options as any).tools;
        if (tools && Array.isArray(tools) && tools.length > 0) {
            // Convert tools to functionDeclarations
            const functionDeclarations = tools.map((tool: any) => {
                let func = tool;
                // Check if it's already in OpenAI format (type: function)
                if (tool.type === 'function' && tool.function) {
                    func = tool.function;
                }

                // Explicitly reconstruct the object to strip extra fields (lc, id, type, etc.)
                return {
                    name: func.name,
                    description: func.description,
                    parameters: func.parameters
                };
            });
            requestPayload.tools = [{ functionDeclarations }];
        }

        // Wrap in Antigravity envelope
        const wrappedBody = {
            project: projectId,
            model: apiModelName,
            request: requestPayload,
            requestType: "agent",
            userAgent: "antigravity",
            requestId: "agent-" + crypto.randomUUID()
        };

        const { ANTIGRAVITY_ENDPOINT_FALLBACKS } = await import("../antigravity/constants");
        let lastError = null;
        let successResponse = null;

        for (const baseEndpoint of ANTIGRAVITY_ENDPOINT_FALLBACKS) {
            const url = `${baseEndpoint}/v1internal:generateContent`;
            console.log(`[Antigravity] Attempting request to: ${url}`);

            try {
                const response = await fetch(url, {
                    method: "POST",
                    headers: {
                        "Authorization": `Bearer ${token.access_token}`,
                        "Content-Type": "application/json",
                        ...ANTIGRAVITY_HEADERS
                    },
                    body: JSON.stringify(wrappedBody)
                });

                if (response.ok) {
                    successResponse = response;
                    console.log(`[Antigravity] Request successful on endpoint: ${baseEndpoint}`);
                    break;
                } else {
                    const errorText = await response.text();
                    console.warn(`[Antigravity] Request failed on ${baseEndpoint}: ${response.status} ${response.statusText} - ${errorText}`);

                    // Don't retry on 400 Bad Request (client error), but DO retry on 403/404/5xx
                    if (response.status === 400) {
                        throw new Error(`Antigravity API error: ${response.status} ${response.statusText} - ${errorText}`);
                    }

                    lastError = new Error(`Antigravity API error: ${response.status} ${response.statusText} - ${errorText}`);
                }
            } catch (e) {
                console.warn(`[Antigravity] Network error on ${baseEndpoint}:`, e);
                lastError = e;
            }
        }

        if (!successResponse) {
            console.error("[Antigravity] All endpoints failed.");
            throw lastError || new Error("Antigravity request failed on all endpoints.");
        }

        const data = await successResponse.json();
        // console.log("[Antigravity] Response Data:", JSON.stringify(data, null, 2)); // Uncomment for full verbosity if needed
        const candidate = data.candidates?.[0];

        // Handle content parts
        let text = "";
        const toolCalls: any[] = [];

        if (candidate?.content?.parts) {
            candidate.content.parts.forEach((p: any) => {
                // Text content
                if (p.text) {
                    // Filter thought parts if strictly needed, but usually just append
                    if (!p.thought && p.type !== 'thinking') {
                        text += p.text;
                    }
                }

                // Tool Call
                if (p.functionCall) {
                    toolCalls.push({
                        name: p.functionCall.name,
                        args: p.functionCall.args,
                        id: crypto.randomUUID(), // Generate ID as Antigravity might not return one tailored for LangChain
                        type: "tool_call"
                    });
                }
            });
        }

        // Fallback if no parts found
        if (!text && candidate?.content?.parts?.[0]?.text) {
            text = candidate.content.parts[0].text;
        }

        const msg = new AIMessage({
            content: text,
            tool_calls: toolCalls.length > 0 ? toolCalls : undefined
        });

        return {
            generations: [
                {
                    text,
                    message: msg,
                    generationInfo: data
                }
            ]
        };
    }
}
