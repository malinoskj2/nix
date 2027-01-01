rec {
  # OpenCode's venice-e2ee provider expects the proxy here, on the host and in every sandbox.
  address = "127.0.0.1:8743";

  opencode = apiKey: {
    package = "@opencode/ai/providers/openai-compatible";
    name = "Venice E2EE";
    settings = {
      baseURL = "http://${address}/v1";
      timeout = 600000;
      inherit apiKey;
    };
    models.e2ee-deepseek-v4-1-flash-1017-abliterated = {
      name = "Venice · DeepSeek V4.1 Flash 1017 Abliterated (E2EE)";
      limit = {
        context = 1000000;
        output = 131072;
      };
      capabilities = {
        input = [ "text" ];
        output = [ "text" ];
        tools = true;
        reasoning.supported = true;
      };
      cost = {
        input = 0.1875;
        cache.read = 0.00375;
        output = 0.75;
      };
    };
  };
}
