{
  autoPatchelfHook,
  cudaPackages,
  fetchPypi,
  fetchurl,
  pkgsWithCuda,
  python3Packages,
  stdenv,
}:

let
  torchPackages = python3Packages.overrideScope (
    final: prev: {
      # The wheels stand in for torch and torchvision, so accelerate and the rest don't pull a
      # second torch.
      torch = final.torch-bin;
      torchvision = final.torchvision-bin;
      # Stock libnvshmem from the release with CUDA on, which cache.nixos-cuda.org has; the
      # release without it gives a different hash, which compiles from source.
      torch-bin = prev.torch-bin.override {
        cudaPackages = cudaPackages.overrideScope (
          _: _: { inherit (pkgsWithCuda.cudaPackages) libnvshmem; }
        );
      };
    }
  );

  pythonPackages = torchPackages.overrideScope (
    final: _prev: {
      # qwen-tts-hf subclasses MimiModel as transformers 5.15 lays it out; later releases split it
      # into encoder and decoder models. 5.15 needs huggingface-hub and tokenizers below 2 and 0.23.
      transformers = final.buildPythonPackage rec {
        pname = "transformers";
        version = "5.15.1";
        format = "wheel";
        src = fetchurl {
          url = "https://files.pythonhosted.org/packages/41/c4/a12e1d9b387fb0c40a57116db82b457e8c771cb419163cda29204d74a595/transformers-${version}-py3-none-any.whl";
          hash = "sha256-t83yOP9YPjpY28f6NNoarwkc4GMUH2WjBTgWC9Wv6T8=";
        };
        dependencies = with final; [
          huggingface-hub
          numpy
          packaging
          pyyaml
          regex
          safetensors
          tokenizers
          tqdm
          typer
        ];
      };

      huggingface-hub = final.buildPythonPackage rec {
        pname = "huggingface-hub";
        version = "1.33.0";
        format = "wheel";
        src = fetchurl {
          url = "https://files.pythonhosted.org/packages/fc/16/963096d224b80909432dc16561a615fd33d2d13beef3ce4c63fa25e40867/huggingface_hub-${version}-py3-none-any.whl";
          hash = "sha256-BOQ0sG4QDt286aboF9cmk6eISxCnm9Z6tICA1cB+uJk=";
        };
        dependencies = with final; [
          click
          filelock
          fsspec
          hf-xet
          httpx
          packaging
          pyyaml
          tqdm
          typing-extensions
        ];
        pythonImportsCheck = [ "huggingface_hub" ];
      };

      tokenizers = final.buildPythonPackage rec {
        pname = "tokenizers";
        version = "0.22.2";
        format = "wheel";
        src = fetchurl {
          url = "https://files.pythonhosted.org/packages/2e/76/932be4b50ef6ccedf9d3c6639b056a967a86258c6d9200643f01269211ca/tokenizers-${version}-cp39-abi3-manylinux_2_17_x86_64.manylinux2014_x86_64.whl";
          hash = "sha256-NpzJ/IzBDLJBQ4c6DZVDi7juJXu4DHGYnj7ikOjXLGc=";
        };
        nativeBuildInputs = [ autoPatchelfHook ];
        buildInputs = [ stdenv.cc.cc.lib ];
        dependencies = [ final.huggingface-hub ];
        pythonImportsCheck = [ "tokenizers" ];
      };

      sox = final.buildPythonPackage rec {
        pname = "sox";
        version = "1.5.0";
        pyproject = true;
        src = fetchPypi {
          inherit pname version;
          hash = "sha256-Ese+W7H1SNiR/hHoLAjPXxoddOIlKY9gCC5a6yRpraA=";
        };
        build-system = [ final.setuptools ];
        dependencies = with final; [
          numpy
          typing-extensions
        ];
        pythonImportsCheck = [ "sox" ];
      };

      qwen-tts-hf = final.buildPythonPackage rec {
        pname = "qwen-tts-hf";
        version = "0.1.1.post1";
        format = "wheel";
        src = fetchurl {
          url = "https://files.pythonhosted.org/packages/ed/14/57e0ba0b84535102e08f33f1e14a2e0975229f5b878290343705727a3a33/qwen_tts_hf-${version}-py3-none-any.whl";
          hash = "sha256-7Vt6rmTPeVJDNp+1ImFz9FmkVonqhtscbT6xT8DCwB0=";
        };
        # Only the demo uses gradio.
        pythonRemoveDeps = [ "gradio" ];
        pythonRelaxDeps = [ "accelerate" ];
        dependencies = with final; [
          accelerate
          einops
          librosa
          onnxruntime
          soundfile
          sox
          torch-bin
          torchaudio-bin
          transformers
        ];
      };

      faster-qwen3-tts = final.buildPythonPackage rec {
        pname = "faster-qwen3-tts";
        version = "0.5.4";
        format = "wheel";
        src = fetchurl {
          url = "https://files.pythonhosted.org/packages/b3/e5/074b3ca7bb05f2d3564a456bc7620c24e65edeb1288c118a4b0506d55f11/faster_qwen3_tts-${version}-py3-none-any.whl";
          hash = "sha256-cUv7bQpw+sF36sSLCnUOBL1ZermqhtNcQnGqFdDRtxY=";
        };
        dependencies = with final; [
          huggingface-hub
          numpy
          qwen-tts-hf
          soundfile
          torch-bin
          transformers
        ];
      };
    }
  );

  python = pythonPackages.python.withPackages (_: [
    pythonPackages.faster-qwen3-tts
    pythonPackages.numpy
    pythonPackages.torch-bin
  ]);
in
python.overrideAttrs (old: {
  passthru = (old.passthru or { }) // {
    inherit pythonPackages;
  };
  meta = (old.meta or { }) // {
    description = "Python with CUDA torch and faster-qwen3-tts, for Tohru's high-VRAM voice";
    platforms = [ "x86_64-linux" ];
  };
})
