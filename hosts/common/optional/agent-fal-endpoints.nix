# Known prices; agents may call other endpoints when fal's estimate prices them.
# Prices are USD from each endpoint's https://fal.ai/models/<id>/llms.txt, at the worst case of
# the options a request leaves at their defaults. A request with every surcharge can pass the
# per-request cap; the broker then refuses it.
let
  when = fields: add: { inherit fields add; };
  whenValue = field: values: add: {
    fields = [ field ];
    inherit values add;
  };
  meshyGeneration = description: {
    inherit description;
    price = 1.2;
    surcharges = [
      (whenValue "texture_resolution" [ "8k" ] 0.2)
      (whenValue "geometry_resolution" [ "2k" "4k" ] 0.2)
      (when [ "add_low_poly" ] 0.4)
      (when [ "enable_rigging" ] 0.2)
      (when [ "enable_animation" ] 0.12)
    ];
  };
  tripoH31 = description: {
    inherit description;
    price = 0.3;
    surcharges = [
      (whenValue "texture_quality" [ "detailed" ] 0.1)
      (whenValue "geometry_quality" [ "detailed" ] 0.2)
      (when [ "quad" ] 0.05)
    ];
  };
  tripoH35 = description: {
    inherit description;
    price = 0.4;
    surcharges = [
      (whenValue "texture_quality" [ "detailed" ] 0.1)
      (whenValue "texture_quality" [ "extreme" ] 0.2)
      (whenValue "geometry_quality" [ "detailed" ] 0.15)
    ];
  };
  tripoP2 = description: {
    inherit description;
    price = 1.1;
    surcharges = [
      (whenValue "texture_quality" [ "detailed" ] 0.1)
      (whenValue "texture_quality" [ "extreme" ] 0.2)
    ];
  };
  meshyT25 = description: {
    inherit description;
    price = 0.6;
    surcharges = [
      (when [ "enable_rigging" ] 0.2)
      (when [ "enable_animation" ] 0.12)
    ];
  };
  hunyuan31Rapid = description: {
    inherit description;
    price = 0.225;
    surcharges = [ (when [ "enable_pbr" ] 0.15) ];
  };
  hyper3dLowpoly = description: {
    inherit description;
    price = 0.2;
    surcharges = [ (when [ "rigging" ] 0.2) ];
  };
  rodinHighpack = description: {
    inherit description;
    price = 0.4;
    surcharges = [ (whenValue "addons" [ "highpack" ] 0.8) ];
  };
  hi3d = description: {
    inherit description;
    # $0.02 per credit: 2048quality with texture and PBR is $2.10, 2048master $9.10.
    price = 2.1;
    surcharges = [ (whenValue "resolution" [ "2048master" ] 7.0) ];
  };
  # SAM 3D bills $0.02 per unit, which fal doesn't define.
  sam3d = description: {
    inherit description;
    price = 0.5;
  };
  hunyuan31 = description: extraViews: {
    inherit description;
    price = 0.375;
    surcharges = [
      (when [ "enable_pbr" ] 0.15)
      (when [ "face_count" ] 0.15)
    ]
    ++ (if extraViews == [ ] then [ ] else [ (when extraViews 0.15) ]);
  };
in
{
  # Images
  "fal-ai/flux/schnell" = {
    description = "FLUX.1 schnell text to image";
    price = 0.05;
    unitField = "num_images";
    maxUnits = 4;
  };
  "fal-ai/flux-pro/v1.1" = {
    description = "FLUX1.1 pro text to image";
    price = 0.16;
    unitField = "num_images";
    maxUnits = 4;
  };
  "fal-ai/nano-banana" = {
    description = "Nano Banana (Gemini) text to image";
    price = 0.04;
    unitField = "num_images";
    maxUnits = 4;
  };
  "fal-ai/nano-banana/edit" = {
    description = "Nano Banana (Gemini) image editing, from image_urls";
    price = 0.04;
    unitField = "num_images";
    maxUnits = 4;
  };

  # Image or text to 3D
  "tripo3d/tripo/v2.5/image-to-3d" = {
    description = "Tripo 2.5 image to 3D (GLB)";
    price = 0.5;
  };
  "tripo3d/h3.1/image-to-3d" = tripoH31 "Tripo H3.1 image to 3D";
  "tripo3d/h3.1/text-to-3d" = tripoH31 "Tripo H3.1 text to 3D";
  "tripo3d/h3.1/multiview-to-3d" = tripoH31 "Tripo H3.1 from 2-4 views (front, left, back, right)";
  "tripo3d/h3.5/image-to-3d" = tripoH35 "Tripo H3.5 image to 3D, up to 8K textures";
  "tripo3d/h3.5/multiview-to-3d" = tripoH35 "Tripo H3.5 from 2-4 views (front, left, back, right)";
  "tripo3d/h3.5/text-to-3d" = tripoH35 "Tripo H3.5 text to 3D, up to 8K textures";
  "tripo3d/p1/image-to-3d" = {
    description = "Tripo P1 image to 3D";
    price = 0.5;
  };
  "tripo3d/p1/text-to-3d" = {
    description = "Tripo P1 text to 3D";
    # Billed in Tripo credits fal doesn't list; P1 image to 3D is $0.50.
    price = 0.6;
  };
  "fal-ai/meshy/v6/image-to-3d" = {
    description = "Meshy 6 image to 3D (GLB, OBJ, FBX, USDZ)";
    price = 1.2;
  };
  "meshy/v7.5/image-to-3d" =
    meshyGeneration "Meshy 7.5 image to 3D, optional remesh, low-poly and rig";
  "meshy/v7.5/text-to-3d" = meshyGeneration "Meshy 7.5 text to 3D, optional remesh, low-poly and rig";
  "meshy/v7.5/multi-image-to-3d" =
    meshyGeneration "Meshy 7.5 from 1-4 views, optional remesh, low-poly and rig";
  "fal-ai/hunyuan-3d/v3.1/pro/image-to-3d" =
    hunyuan31 "Hunyuan3D 3.1 Pro image to 3D, optional extra views"
      [
        "back_image_url"
        "left_image_url"
        "right_image_url"
        "top_image_url"
        "bottom_image_url"
        "left_front_image_url"
        "right_front_image_url"
      ];
  "fal-ai/hunyuan-3d/v3.1/pro/text-to-3d" = hunyuan31 "Hunyuan3D 3.1 Pro text to 3D" [ ];
  "fal-ai/hunyuan-3d/v3.1/rapid/image-to-3d" = hunyuan31Rapid "Hunyuan3D 3.1 Rapid image to 3D";
  "fal-ai/hunyuan-3d/v3.1/rapid/text-to-3d" = hunyuan31Rapid "Hunyuan3D 3.1 Rapid text to 3D";
  "hunyuan-3d/v3.6/image-to-3d" = {
    description = "Hunyuan3D 3.6 image to 3D, up to 8K and seamless textures";
    price = 1.4;
    surcharges = [ (when [ "view_images" ] 0.6) ];
  };
  "hunyuan-3d/v3.6/text-to-3d" = {
    description = "Hunyuan3D 3.6 text to 3D, up to 8K textures";
    price = 2.0;
  };
  "fal-ai/hyper3d/rodin/v2.5" = rodinHighpack "Hyper3D Rodin Gen-2.5, image (up to 5) or text to 3D";
  "fal-ai/hyper3d/rodin/v2.5/text-to-3d" = rodinHighpack "Hyper3D Rodin Gen-2.5 text to 3D";
  "fal-ai/hyper3d/rodin/v2.5/fast" = {
    description = "Hyper3D Rodin Gen-2.5 fast draft, image or text to 3D";
    price = 0.1;
  };
  "fal-ai/hyper3d/rodin/v2.5/text-to-3d/fast" = {
    description = "Hyper3D Rodin Gen-2.5 fast draft text to 3D";
    price = 0.1;
  };
  "fal-ai/trellis-2" = {
    description = "TRELLIS 2 image to 3D";
    price = 0.35;
  };
  "fal-ai/trellis" = {
    description = "TRELLIS image to 3D, fast and cheap";
    price = 0.05;
  };
  "fal-ai/trellis/multi" = {
    description = "TRELLIS from several images, fast and cheap";
    price = 0.05;
  };
  "hitem3d/hi3d/v3.0/image-to-3d" = hi3d "Hi3D 3.0 image to 3D, PBR, up to 2048 geometry";
  "hitem3d/hi3d/v3.0/multi-view-to-3d" = hi3d "Hi3D 3.0 from front, back, left and right views";
  "speridlabs/idol/max" = {
    description = "Idol Max image to 30k-tri game mesh, optional rig and walk, run, jump, idle clips";
    price = 0.2;
    surcharges = [
      (when [ "enable_pbr" ] 0.1)
      (when [ "rig" ] 0.05)
    ];
  };
  "speridlabs/idol/max/turbo" = {
    description = "Idol Max Turbo image to game mesh in about 20 s, optional rig";
    price = 0.1;
    surcharges = [
      (when [ "enable_pbr" ] 0.1)
      (when [ "rig" ] 0.025)
    ];
  };
  "meshy/relief" = {
    description = "Meshy relief: image to an embossed or engraved plaque with a flat back";
    price = 0.8;
  };
  "bytedance/seed3d/v3" = {
    description = "Seed3D 3.0 from 1-6 views, PBR, many export formats";
    # Billed by token: medium geometry and 8K textures are about $0.65.
    price = 0.8;
    surcharges = [
      (whenValue "geometry_quality" [ "high" ] 0.25)
      (whenValue "geometry_quality" [ "xhigh" ] 0.35)
      (whenValue "geometry_quality" [ "ultra" ] 2.4)
    ];
  };

  # Low-poly and clean topology
  "meshy/t2.5/image-to-3d" =
    meshyT25 "Meshy Smart Topology image to 3D, up to 30k tris, optional rig";
  "meshy/t2.5/text-to-3d" = meshyT25 "Meshy Smart Topology text to 3D, up to 30k tris, optional rig";
  "hyper3d/lowpoly/image-to-3d" =
    hyper3dLowpoly "Hyper3D low-poly from 1-5 images, quad or tris, optional rig";
  "hyper3d/lowpoly/text-to-3d" =
    hyper3dLowpoly "Hyper3D low-poly text to 3D, quad or tris, optional rig";
  "hyper3d/lowpoly/mesh-to-3d" =
    hyper3dLowpoly "Hyper3D low-poly from a high-poly mesh, baking its textures, optional rig";
  "tripo3d/p2/image-to-3d" = tripoP2 "Tripo P2 low-poly image to 3D, 48-50000 faces";
  "tripo3d/p2/text-to-3d" = tripoP2 "Tripo P2 low-poly text to 3D, 48-50000 faces";

  # Remeshing and splitting an existing mesh
  "tripo3d/tripo/remesh" = {
    description = "Tripo remesh a mesh (mesh_url) to 500-20000 tris or quads, baking textures";
    # Billed in units fal doesn't define.
    price = 0.5;
  };
  "tripo3d/tripo/segment" = {
    description = "Tripo split a mesh (mesh_url) into semantic parts";
    # Billed in units fal doesn't define.
    price = 0.5;
  };
  "hitem3d/hi3d/split" = {
    description = "Hi3D split a mesh into printable parts with joints";
    price = 0.4;
  };
  "hitem3d/hi3d/multicolor" = {
    description = "Hi3D turn a textured mesh into a few-color mesh for multicolor printing";
    price = 0.4;
  };

  # Texturing an existing mesh (model_url: GLB, glTF, OBJ, FBX or STL)
  "meshy/v7/retexture" = {
    description = "Meshy 7 retexture a mesh from text or a reference image, optional PBR";
    price = 0.3;
    surcharges = [ (whenValue "texture_resolution" [ "8k" ] 0.15) ];
  };
  "meshy/n1/retexture" = {
    description = "Meshy N1 retexture a mesh from 1-4 reference views";
    price = 0.3;
  };
  "fal-ai/trellis-2/retexture" = {
    description = "TRELLIS 2 retexture a mesh (mesh_url) from an image";
    price = 0.24;
  };
  "bytedance/seed3d/v3/texture" = {
    description = "Seed3D 3.0 PBR texture a mesh from 1-6 views, up to 8K, optional keep UVs";
    # Billed by token: about $0.29 at 4K and $0.43 at 8K.
    price = 0.4;
    surcharges = [ (whenValue "texture_resolution" [ "8k" ] 0.2) ];
  };
  "hitem3d/hi3d/texture" = {
    description = "Hi3D texture a mesh from a reference image, optional PBR";
    # $0.02 per credit; on Hi3D 3.0 texture and PBR are 15 credits, $0.30.
    price = 0.5;
  };

  # Materials
  "fal-ai/patina/material/extract" = {
    description = "Patina seamless tiling texture and PBR maps from an image";
    # $0.10 + $0.02/MP + $0.01/MP per map, plus upscaling; base covers 1.5 MP with every map.
    price = 0.25;
    unitField = "num_images";
    maxUnits = 4;
    surcharges = [
      (when [ "image_size" ] 0.3)
      (whenValue "upscale_factor" [ "2" ] 0.15)
      (whenValue "upscale_factor" [ "4" ] 0.45)
    ];
  };

  # Rigging and animation
  "meshy/rigging" = {
    description = "Meshy humanoid rig from a GLB, optional animation";
    price = 0.2;
    surcharges = [ (when [ "enable_animation" ] 0.12) ];
  };
  "meshy/rigging/multi-animation" = {
    description = "Meshy humanoid rig from a GLB with up to 10 animation clips";
    price = 0.2;
    surcharges = [
      {
        fields = [ "animation_action_ids" ];
        add = 0.12;
        perItem = true;
      }
    ];
  };
  "hyper3d/rigging" = {
    description = "Hyper3D rig any character (humanoid, quadruped, bird...) with animation presets";
    price = 0.2;
  };
  "fal-ai/hunyuan-motion" = {
    description = "HY-Motion text to 3D human motion (FBX)";
    price = 0.1;
  };
  "fal-ai/hunyuan-motion/fast" = {
    description = "HY-Motion fast text to 3D human motion (FBX)";
    price = 0.06;
  };

  # Parts
  "fal-ai/sam-3/3d-objects" = sam3d "SAM 3D: separate objects in an image into individual meshes";
  "fal-ai/sam-3/3d-body" = sam3d "SAM 3D Body: human body mesh and pose from an image";
  "fal-ai/sam-3/3d-align" =
    sam3d "SAM 3D: place a SAM 3D body mesh and object mesh in the image's scene";
}
