#pragma once

#include "lemon/backends/backend_descriptor.h"

namespace lemon {
namespace backends {
namespace llamacpp {

// The llamacpp backend descriptor (plain data). Header-only `inline const` so it
// links into both the lemonade CLI and lemond without a separate source file.
inline const BackendDescriptor descriptor = {
    /*recipe*/          "llamacpp",
    /*display_name*/    "Llama.cpp GPU",
#ifdef _WIN32
    /*binary*/          "llama-server.exe",
#else
    /*binary*/          "llama-server",
#endif
    /*config_section*/  "",  // defaults to recipe
    /*default_device*/  DEVICE_GPU,   // cpu/system variants resolve to CPU via effective_device()
    /*slot_policy*/     SlotPolicy::Standard,
    /*selectable_backend*/ true,
    /*uses_ctx_size*/   true,
    /*dynamic_models*/  false,
    /*options*/ {
        {"llamacpp_engine", "--llamacpp-engine", "", "STRING",
         "Named custom llama.cpp engine build (config.json llamacpp.custom_engines); overrides llamacpp_backend and the binary path", "Llama.cpp Backend Options"},
        {"llamacpp_backend", "--llamacpp", "", "BACKEND",
         "LlamaCpp backend to use", "Llama.cpp Backend Options"},
        {"llamacpp_device", "--llamacpp-device", "", "DEVICES",
         "Comma-separated list of accelerator devices to use (e.g. Vulkan0)", "Llama.cpp Backend Options"},
        {"llamacpp_args", "--llamacpp-args", "", "ARGS",
         "Custom arguments to pass to llama-server", "Llama.cpp Backend Options"},
        {"llamacpp_env", "--llamacpp-env", "", "STRING",
         "Environment variables for llama-server, KEY=VALUE separated by newlines or ';'", "Llama.cpp Backend Options"},
        // Consumed only when the selected engine's driver is not llama.cpp
        // (config.json llamacpp.custom_engines "driver": "gufo").
        {"gufo_args", "--gufo-args", "", "ARGS",
         "Gufo-driver engines: extra arguments for `gufo serve`", "Engine Driver Options"},
        {"gufo_think", "--gufo-think", "", "STRING",
         "Gufo-driver engines: reasoning default on/off/auto (--think)", "Engine Driver Options"},
        {"gufo_sessions", "--gufo-sessions", "", "STRING",
         "Gufo-driver engines: preallocated GPU request sessions 1-8 (--sessions)", "Engine Driver Options"},
        {"halowin_engine_args", "--halowin-engine-args", "", "ARGS",
         "HaloWin-driver engines: extra arguments for the qwenox engine process", "Engine Driver Options"},
        {"halowin_args", "--halowin-args", "", "ARGS",
         "HaloWin-driver engines: extra arguments for the qwenox OpenAI front-end", "Engine Driver Options"},
        {"halowin_parallel", "--halowin-parallel", "", "STRING",
         "HaloWin-driver engines: concurrent serve slots 1-8 (QWENOX_PARALLEL)", "Engine Driver Options"},
        {"halowin_prefill_chunk", "--halowin-prefill-chunk", "", "STRING",
         "HaloWin-driver engines: prefill chunk tokens (QWENOX_PREFILL_CHUNK)", "Engine Driver Options"},
        {"halowin_mtp_gamma", "--halowin-mtp-gamma", "", "STRING",
         "HaloWin-driver engines: fixed MTP draft length 1-8 (QWENOX_SPEC_GAMMA)", "Engine Driver Options"},
        {"halowin_moe_a4", "--halowin-moe-a4", "", "STRING",
         "HaloWin-driver engines: prefill 4-bit MoE activation 0-3 (QWENOX_MOE_A4; empty = 3)", "Engine Driver Options"},
        {"halowin_kv_type", "--halowin-kv-type", "", "STRING",
         "HaloWin-driver engines: KV encoding bf16|fp16|q8|nvfp4 (QWENOX_KV_TYPE; empty = q8)", "Engine Driver Options"},
        {"halowin_kv_pool_tokens", "--halowin-kv-pool-tokens", "", "STRING",
         "HaloWin-driver engines: KV page pool tokens (QWENOX_KV_POOL_TOKENS; empty = slots x ctx)", "Engine Driver Options"},
        {"halowin_reasoning_effort", "--halowin-reasoning-effort", "", "STRING",
         "HaloWin-driver engines: default thinking effort off|low|medium|xhigh for requests that omit it (empty = engine default)", "Engine Driver Options"},
    },
    /*support*/ {
        {"system", {"linux"}, {{"cpu", {"x86_64", "arm64"}}}, "x86_64/ARM64 CPU, GPU"},
        {"metal", {"macos"}, {{"metal", {}}}, "Apple Silicon GPU"},
        {"cuda", {"windows", "linux"},
         {{"nvidia_gpu", {"sm_75", "sm_80", "sm_86", "sm_89", "sm_90", "sm_100", "sm_120", "sm_121"}}}, "NVIDIA GPUs (Turing or newer)**"},
        {"vulkan", {"windows", "linux"}, {{"cpu", {"x86_64", "arm64"}}, {"amd_gpu", {}}}, "x86_64 CPU, AMD iGPU, AMD dGPU; ARM64 CPU/GPU (Linux)"},
        {"rocm", {"windows", "linux"},
         {{"amd_gpu", {"gfx103X", "gfx110X", "gfx1150", "gfx1151", "gfx1152", "gfx120X", "gfx908", "gfx90a", "gfx942", "gfx950"}}}, "AMD GPUs supported by ROCm",
         // CDNA arches (gfx908, gfx90a, gfx942) lack Windows ROCm binaries; gfx950
         // additionally lacks a nightly-channel asset.
         {{"gfx950", {/*os*/ {"linux"}, /*channels*/ {"stable"}}},
          {"gfx908", {/*os*/ {"linux"}, /*channels*/ {}}},
          {"gfx90a", {/*os*/ {"linux"}, /*channels*/ {}}},
          {"gfx942", {/*os*/ {"linux"}, /*channels*/ {}}}}},
        {"cpu", {"windows", "linux"}, {{"cpu", {"x86_64", "arm64"}}}, "x86_64 CPU; ARM64 CPU (Linux)"},
    },
    /*supported_modes*/ {"chat", "embeddings", "reranking"},
    /*required_checkpoints*/ {"main"},
    /*default_capabilities*/ {},
    /*experimental*/    false,
    /*web_display_name*/ "llama.cpp GPU",
    /*rocm_channels*/   {"stable", "nightly"},
    /*exposes_prometheus_metrics*/ true,
    /*rocm_requires_cwsr_fix*/ true,
    /*version_policy*/  VersionPolicy::Exact,
    /*self_manages_downloads*/ false,
    /*takes_args*/      true,
    /*arg_variants*/    {"rocm", "vulkan", "cpu"},
    /*bin_variants*/    {"rocm", "vulkan", "cuda", "cpu"},
    /*config_extra*/    {{"prefer_system", true}, {"custom_engines", nlohmann::json::object()}, {"engines_dir", ""}},
};

}  // namespace llamacpp
}  // namespace backends
}  // namespace lemon
