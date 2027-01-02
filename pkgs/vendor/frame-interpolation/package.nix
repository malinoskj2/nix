{
  applyPatches,
  fetchFromGitHub,
  lib,
  makeWrapper,
  pkgsWithCuda,
  stdenvNoCC,
}:

let
  pythonPackages = pkgsWithCuda.python3Packages;
  inherit (pkgsWithCuda) cudaPackages;

  python = pythonPackages.python.withPackages (
    _ps:
    (with pythonPackages; [
      av
      einops
      ftfy
      imageio
      imageio-ffmpeg
      iopath
      kornia
      omegaconf
      open-clip-torch
      opencv4
      packaging
      pandas
      pycocotools
      pytorch-lightning
      pyyaml
      safetensors
      scipy
      timm
    ])
  );

  nvrtc = "${lib.getLib cudaPackages.cuda_nvrtc}/lib";

  sam3 = applyPatches {
    src = fetchFromGitHub {
      owner = "facebookresearch";
      repo = "sam3";
      rev =
        (builtins.fromJSON (builtins.readFile ../../services/local-models/catalog.json))
        .runtimeSources."facebookresearch/sam3";
      hash = "sha256-PWAcMm1OTfwjzst/+2jFu4DLdmv8o3Us4CB2auVpA4w=";
    };
    patches = [
      ./sam3-session-offload.patch
      ./sam3-propagation.patch
    ];
  };

  tooncrafter = applyPatches {
    name = "tooncrafter-source";
    src = fetchFromGitHub {
      owner = "Doubiiu";
      repo = "ToonCrafter";
      rev = "b0c47ff339c5e5ec45b84d0c6587850f242d41ef";
      hash = "sha256-A14R4RuoLIMjSpV5/CoZfv/Zo4Lkp+GVljN9Il9mqTw=";
    };
    patches = [
      # open_clip 3 removed dual patchnorm and runs its attention blocks batch-first.
      ./tooncrafter-open-clip-3.patch
      # The dual-ref VAE called xformers whether or not it was installed.
      ./tooncrafter-sdpa.patch
      # torchvision 0.26 removed write_video, and a savedir containing "samples" was rewritten.
      ./tooncrafter-save-results.patch
    ];
  };
in
stdenvNoCC.mkDerivation {
  pname = "frame-interpolation";
  version = "0-unstable-2026-11-18";

  dontUnpack = true;
  nativeBuildInputs = [ makeWrapper ];

  installPhase = ''
    runHook preInstall
    share=$out/share/frame-interpolation
    mkdir -p $share $out/bin
    cp -r ${tooncrafter} $share/tooncrafter
    chmod -R u+w $share

    # The Lightning checkpoint holds more than tensors; it is the pinned official file.
    substituteInPlace $share/tooncrafter/scripts/evaluation/inference.py \
      --replace-fail 'torch.load(ckpt, map_location="cpu")' 'torch.load(ckpt, map_location="cpu", weights_only=False)'
    substituteInPlace $share/tooncrafter/lvdm/modules/encoders/condition.py \
      --replace-fail 'pretrained=version)' 'pretrained=os.environ.get("TOONCRAFTER_OPENCLIP", version))' \
      --replace-fail 'pretrained=version, )' 'pretrained=os.environ.get("TOONCRAFTER_OPENCLIP", version), )'
    sed -i '1i import os' $share/tooncrafter/lvdm/modules/encoders/condition.py

    makeWrapper ${python.interpreter} $out/bin/tooncrafter \
      --prefix LD_LIBRARY_PATH : ${nvrtc} \
      --add-flags "$share/tooncrafter/scripts/evaluation/inference.py" \
      --run 'models=''${MODEL_ROOT:-''${XDG_DATA_HOME:-$HOME/.local/share}/models}/by-name' \
      --run 'export TOONCRAFTER_OPENCLIP=''${TOONCRAFTER_OPENCLIP:-$models/openclip-vit-h-14/open_clip_model.safetensors}' \
      --add-flags '--ckpt_path "$models/tooncrafter/model.ckpt"' \
      --add-flags "--config $share/tooncrafter/configs/inference_512_v1.0.yaml" \
      --add-flags '--n_samples 1 --bs 1 --height 320 --width 512 --unconditional_guidance_scale 7.5' \
      --add-flags '--ddim_steps 50 --ddim_eta 1.0 --text_input --video_length 16 --frame_stride 10' \
      --add-flags "--timestep_spacing uniform_trailing --guidance_rescale 0.7 --perframe_ae --interp"

    makeWrapper ${python.interpreter} $out/bin/sam3-python \
      --prefix LD_LIBRARY_PATH : ${nvrtc} \
      --prefix PYTHONPATH : ${sam3}
    runHook postInstall
  '';

  passthru = { inherit python; };

  meta = {
    description = "ToonCrafter frame interpolation and the SAM 3.1 segmentation runtime";
    license = lib.licenses.unfree;
    platforms = [ "x86_64-linux" ];
    mainProgram = "tooncrafter";
  };
}
