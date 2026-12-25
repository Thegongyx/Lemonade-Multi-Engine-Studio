#pragma once

#include "lemon/backends/backend_descriptor.h"

namespace lemon {
namespace backends {
namespace halowin {

// The halowin backend descriptor (plain data). Header-only `inline const` so it
// links into both the lemonade CLI and lemond without a separate source file.
//
// Wraps gfx1151-engine (qwenox engine + qwenox API), a gfx1151-specific MoE
// inference engine. Models are local .hgn bundles discovered from disk, so the
// recipe is dynamic_models: ModelManager asks HalowinOps::discover_models()
// instead of server_models.json.
inline const BackendDescriptor descriptor = {
    /*recipe*/          "halowin",
    /*display_name*/    "HaloWin (gfx1151)",
#ifdef _WIN32
    /*binary*/          "qwenox-win.exe",
#else
    /*binary*/          "qwenox-win",
#endif
    /*config_section*/  "halowin",
    /*default_device*/  DEVICE_GPU,
    /*slot_policy*/     SlotPolicy::Standard,
    /*selectable_backend*/ false,
    /*uses_ctx_size*/   true,
    /*dynamic_models*/  true,  // models come from scanning halowin_models_dir
    /*options*/ {
        {"halowin_args", "--halowin-args", "", "ARGS",
         "Extra arguments passed to the qwenox API (OpenAI front-end)", "HaloWin Options"},
        {"halowin_engine_args", "--halowin-engine-args", "", "ARGS",
         "Extra arguments passed to the qwenox engine", "HaloWin Options"},
        {"halowin_bin_dir", "--halowin-bin-dir", "", "STRING",
         "Directory containing qwenox-engine-win.exe / qwenox-win.exe; overrides the installed engine",
         "HaloWin Options"},
        {"halowin_models_dir", "--halowin-models-dir", "", "STRING",
         "Directory scanned for .hgn model sets", "HaloWin Options"},
        {"halowin_prefill_chunk", "--halowin-prefill-chunk", "", "STRING",
         "Prefill chunk in tokens (QWENOX_PREFILL_CHUNK); Windows 4096 saves ~3.5 GiB VRAM",
         "HaloWin Options"},
        {"halowin_mtp_gamma", "--halowin-mtp-gamma", "", "STRING",
         "MTP speculative draft length 1-8 (QWENOX_SPEC_GAMMA); empty = upstream auto "
         "(greedy 4, sampling adaptive 3-7)",
         "HaloWin Options"},
        {"halowin_parallel", "--halowin-parallel", "", "STRING",
         "Concurrent serve slots 1-8 (QWENOX_PARALLEL); slots share the paged KV pool, "
         "each extra slot costs ~0.12 GiB VRAM",
         "HaloWin Options"},
        {"halowin_moe_a4", "--halowin-moe-a4", "", "STRING",
         "Prefill 4-bit MoE activation 0-3 (QWENOX_MOE_A4; empty = 3)",
         "HaloWin Options"},
        {"halowin_kv_type", "--halowin-kv-type", "", "STRING",
         "KV encoding bf16|fp16|q8|nvfp4 (QWENOX_KV_TYPE; empty = q8)",
         "HaloWin Options"},
        {"halowin_kv_pool_tokens", "--halowin-kv-pool-tokens", "", "STRING",
         "KV page pool tokens (QWENOX_KV_POOL_TOKENS; empty = slots x ctx)",
         "HaloWin Options"},
        {"halowin_reasoning_effort", "--halowin-reasoning-effort", "", "STRING",
         "Default thinking effort off|low|medium|xhigh for requests that omit it (empty = engine default)",
         "HaloWin Options"},
    },
    /*support*/ {
        {"win", {"windows"}, {{"amd_gpu", {"gfx1151"}}}, "AMD Radeon 8060S / Strix Halo (gfx1151)"},
    },
    /*supported_modes*/ {"chat"},
    /*required_checkpoints*/ {"main"},
    /*default_capabilities*/ {},
    /*experimental*/    true,
    /*web_display_name*/ "HaloWin",
    /*rocm_channels*/   {},
    /*exposes_prometheus_metrics*/ false,
    /*rocm_requires_cwsr_fix*/ false,
    /*version_policy*/  VersionPolicy::Exact,
    /*self_manages_downloads*/ false,
    /*takes_args*/      false,
    /*arg_variants*/    {},
    /*bin_variants*/    {"win"},
    /*config_extra*/    {{"halowin_models_dir", ""}, {"halowin_bin_dir", ""},
                         {"halowin_args", ""}, {"halowin_engine_args", ""},
                         {"halowin_prefill_chunk", ""}, {"halowin_mtp_gamma", ""},
                         {"halowin_parallel", ""}, {"halowin_moe_a4", ""},
                         {"halowin_kv_type", ""}, {"halowin_kv_pool_tokens", ""},
                         {"halowin_reasoning_effort", ""}},
};

}  // namespace halowin
}  // namespace backends
}  // namespace lemon
