{
  cudaPackages,
  fetchPypi,
  fetchurl,
  pkgsWithCuda,
  python3Packages,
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
        # The 12 Hz tokenizer subclassed MimiModel as Transformers 5.15 laid it out; this vendors Mimi's encoder
        # half with the same parameter names, so its checkpoint loads on any 5.x.
        postInstall = ''
          patch -p1 -d $out/${final.python.sitePackages} < ${./mimi-encoder.patch}
          # librosa's numba functions cache next to their source, which the import check can't write.
          export NUMBA_CACHE_DIR=$TMPDIR/numba
        '';
        pythonImportsCheck = [ "qwen_tts.core.tokenizer_12hz.modeling_qwen3_tts_tokenizer_v2" ];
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
        # It asks for huggingface-hub 1.x but uses only Transformers' API.
        pythonRelaxDeps = [ "huggingface-hub" ];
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
