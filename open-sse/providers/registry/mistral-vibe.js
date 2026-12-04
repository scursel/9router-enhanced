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
  transport: { baseUrl: "acp://mistral-vibe", format: "openai" },
  models: [{ id: "default", name: "Vibe CLI default" }],
  serviceKinds: ["llm"],
  features: { usage: true, usageApikey: true },
};
