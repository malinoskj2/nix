rec {
  port = 8744;
  socket = "dory2/http.sock";
  opencode.providers.local-dory = {
    name = "Dory";
    package = "@opencode/ai/providers/openai-compatible";
    settings = {
      baseURL = "http://127.0.0.1:${toString port}/v1";
      timeout = 600000;
    };
    models.dory2-4b-nvfp4 = {
      name = "NVIDIA Dory 2.0 4B NVFP4";
      limit = {
        context = 131072;
        output = 16384;
      };
      capabilities = {
        input = [ "text" ];
        output = [ "text" ];
        tools = true;
        reasoning = {
          supported = true;
          effort = [
            "none"
            "low"
            "medium"
            "high"
          ];
        };
      };
    };
  };
}
