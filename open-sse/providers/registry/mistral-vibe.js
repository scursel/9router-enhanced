import { VIBE_STALL_TIMEOUT_MS } from "../../config/runtimeConfig.js";

export default {
  id: "mistral-vibe",
  alias: "mistral-vibe",
  category: "apikey",
  display: {
    name: "Mistral Vibe CLI",
    icon: "air",
    color: "#FF7000",
    textIcon: "MV",
    notice: { text: "Use a Mistral Vibe plan key. Requires vibe-acp on the router host. Text chat only." },
  },
  transport: { baseUrl: "acp://mistral-vibe", format: "openai", stallTimeoutMs: VIBE_STALL_TIMEOUT_MS },
  models: [
    { id: "default", name: "Vibe CLI default" },
    { id: "mistral-large-4-0", name: "Mistral Large 4" },
    { id: "zai-glm-5-3", name: "GLM 5.3 (Mistral Hosted)" },
    { id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash (Mistral Hosted)" },
    { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash (Mistral Hosted)" },
  ],
  serviceKinds: ["llm"],
  features: { usage: true, usageApikey: true },
};
