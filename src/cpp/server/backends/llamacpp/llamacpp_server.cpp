#include "lemon/backends/halowin/halowin_server.h"
#include "lemon/backends/llamacpp/llamacpp_server.h"
#include "lemon/backends/llamacpp/engine_driver.h"
#include "lemon/backends/llamacpp/llamacpp.h"
#include "lemon/backends/llamacpp/llamacpp_gguf.h"
#include "lemon/backends/llamacpp/llamacpp_request.h"
#include "llamacpp_system_utils.h"
#include "lemon/backends/backend_registry.h"
#include "lemon/backends/backend_ops.h"
#include "lemon/backends/backend_utils.h"
#include "lemon/gguf_capabilities.h"
#include "lemon/gguf_reader.h"
#include "lemon/model_manager.h"
#include <algorithm>
#include <cctype>
#include <filesystem>
#include <regex>
#include <system_error>
#include <utility>
#include "lemon/auto_tune.h"
#include "lemon/backend_manager.h"
#include "lemon/runtime_config.h"
#include "lemon/utils/custom_args.h"
#include "lemon/utils/recipe_arg_resolver.h"
#include "lemon/utils/process_manager.h"
#include "lemon/utils/json_utils.h"
#include "lemon/utils/path_utils.h"
#include "lemon/error_types.h"
#include "lemon/system_info.h"
#include <algorithm>
#include <cstdlib>
#include <cstring>
#include <filesystem>
#include <iostream>
#include <lemon/utils/aixlog.hpp>
#include <set>
#ifdef __APPLE__
#include <pwd.h>
#include <unistd.h>
#endif

#ifdef _WIN32
    #include <windows.h>
#elif defined(__APPLE__)
    #include <mach-o/dyld.h>
    #include <limits.h>
#else
    #include <sys/stat.h>
    #include <unistd.h>
#endif

namespace fs = std::filesystem;
using namespace lemon::utils;

// Engine-driver helpers (engine_driver.h): the process-and-command-line layer
// for engines that are not llama-server. The body of this file sits in
// lemon::backends, so alias the nested namespace for readable call sites.
namespace engine_driver = lemon::backends::llamacpp::engine_driver;

namespace lemon {
namespace backends {

// Helper to push reserved flags and their aliases
static void push_reserved(std::set<std::string>& reserved,
                    const std::string& key,
                    const std::vector<std::string>& aliases) {
    reserved.insert(key);
    reserved.insert(aliases.begin(), aliases.end());
}

// Helper to add a flag-only argument (e.g., --jinja, --embeddings)
static void push_arg(std::vector<std::string>& args,
                    std::set<std::string>& reserved,
                    const std::string& key,
                    const std::vector<std::string>& aliases = {}) {
    args.push_back(key);
    push_reserved(reserved, key, aliases);
}

// Helper to add a flag-value pair (e.g., --port 13305, -m model.gguf)
static void push_arg(std::vector<std::string>& args,
                    std::set<std::string>& reserved,
                    const std::string& key,
                    const std::string& value,
                    const std::vector<std::string>& aliases = {}) {
    args.push_back(key);
    args.push_back(value);
    push_reserved(reserved, key, aliases);
}

// True when the user's custom args already name this flag or one of its aliases.
static bool custom_args_has_any(const std::vector<std::string>& tokens,
                                const std::string& key,
                                const std::vector<std::string>& aliases) {
    if (custom_args_has_flag(tokens, key)) return true;
    for (const auto& alias : aliases) {
        if (custom_args_has_flag(tokens, alias)) return true;
    }
    return false;
}

// Push a lemonade-managed flag-value pair UNLESS the user already provided it.
// A hand-written value always wins: lemonade neither injects its own value nor
// reserves the flag in that case.
static void push_managed_arg(std::vector<std::string>& args,
                             std::set<std::string>& reserved,
                             const std::vector<std::string>& user_tokens,
                             const std::string& key,
                             const std::string& value,
                             const std::vector<std::string>& aliases = {}) {
    if (custom_args_has_any(user_tokens, key, aliases)) return;
    push_arg(args, reserved, key, value, aliases);
}

// Flag-only variant of push_managed_arg.
static void push_managed_flag(std::vector<std::string>& args,
                              std::set<std::string>& reserved,
                              const std::vector<std::string>& user_tokens,
                              const std::string& key,
                              const std::vector<std::string>& aliases = {}) {
    if (custom_args_has_any(user_tokens, key, aliases)) return;
    push_arg(args, reserved, key, aliases);
}

static std::string resolve_llamacpp_backend(const std::string& backend) {
    if (backend == "rocm") {
        // Map "rocm" to the appropriate channel based on config
        std::string channel = "stable";  // default to stable for now
        if (auto* cfg = RuntimeConfig::global()) {
            channel = cfg->rocm_channel();
        }
        return "rocm-" + channel;
    }
    return backend;
}

static bool is_llamacpp_rocm_backend(const std::string& backend) {
    return backend == "rocm-stable" || backend == "rocm-nightly";
}

static bool is_llamacpp_cuda_backend(const std::string& backend) {
    return backend == "cuda";
}

// A --device value only exists on the backend it names. Passing e.g. ROCm0 to a
// Vulkan build makes llama-server abort outright ("invalid device: ROCm0")
// instead of falling back, which is what happens when a model that was pinned to
// one engine is switched to an engine of a different backend.
static bool device_valid_for_backend(const std::string& device, const std::string& resolved_backend) {
    if (device.empty()) return true;
    if (is_llamacpp_rocm_backend(resolved_backend)) return device.rfind("ROCm", 0) == 0;
    if (resolved_backend == "vulkan") return device.rfind("Vulkan", 0) == 0;
    if (resolved_backend == "cuda") return device.rfind("CUDA", 0) == 0;
    if (resolved_backend == "metal") return device.rfind("MTL", 0) == 0;
    if (resolved_backend == "cpu") return false;
    return true;
}

// Value of a --device/-dev token in a raw args string ("" when absent).
static std::string device_value_in_args(const std::string& args) {
    const auto tokens = utils::parse_custom_args(args, true);
    for (size_t i = 0; i < tokens.size(); ++i) {
        std::string flag = tokens[i];
        const size_t eq = flag.find('=');
        if (eq != std::string::npos) {
            const std::string key = flag.substr(0, eq);
            if (key == "--device" || key == "-dev") return flag.substr(eq + 1);
            continue;
        }
        if (flag == "--device" || flag == "-dev") {
            return i + 1 < tokens.size() ? tokens[i + 1] : std::string();
        }
    }
    return "";
}

// Order-preserving removal of every --device/-dev token (and its value).
static std::string strip_device_tokens(const std::string& args) {
    const auto tokens = utils::parse_custom_args(args, true);
    std::string result;
    for (size_t i = 0; i < tokens.size(); ++i) {
        std::string flag = tokens[i];
        const size_t eq = flag.find('=');
        const std::string key = eq != std::string::npos ? flag.substr(0, eq) : flag;
        if (key == "--device" || key == "-dev") {
            if (eq == std::string::npos && i + 1 < tokens.size() && !tokens[i + 1].empty() &&
                tokens[i + 1][0] != '-') {
                ++i;
            }
            continue;
        }
        if (!result.empty()) result += " ";
        result += tokens[i];
    }
    return result;
}

// A named, user-supplied engine build from config.json's
// llamacpp.custom_engines map. Lets models on the same backend type (e.g. two
// ROCm builds) run different compiled binaries — or, with driver="gufo", a
// different engine entirely.
struct CustomEngine {
    std::string name;
    std::string path;
    std::string backend;
    std::string device;
    std::vector<std::pair<std::string, std::string>> env;
    // Which program the record points at and how to drive it (see engine_driver.h).
    std::string driver = engine_driver::kLlamacpp;
    // Optional capability hints: models this engine refuses to load. Empty means
    // "do not check".
    std::vector<std::string> architectures;
    std::vector<std::string> tensor_types;
    bool valid = false;
};

static std::vector<std::string> json_string_array(const json& entry, const char* key) {
    std::vector<std::string> values;
    if (entry.contains(key) && entry[key].is_array()) {
        for (const auto& item : entry[key]) {
            if (item.is_string()) values.push_back(item.get<std::string>());
        }
    }
    return values;
}


// Canonical backend + default device for a backend downloaded through the WebUI,
// whose directory name carries the channel ("rocm-stable", "vulkan-stable", "cpu").
static void downloaded_engine_backend_device(const std::string& name,
                                             std::string& backend,
                                             std::string& device) {
    auto starts_with = [&name](const char* prefix) { return name.rfind(prefix, 0) == 0; };
    if (starts_with("rocm")) {
        backend = "rocm";
        device = "ROCm0";
    } else if (starts_with("vulkan")) {
        backend = "vulkan";
        device = "Vulkan0";
    } else {
        backend = "cpu";
    }
}

static CustomEngine resolve_custom_engine(const std::string& name) {
    CustomEngine engine;
    engine.name = name;
    if (name.empty()) return engine;

    // 1) A named build registered in config.json's llamacpp.custom_engines.
    if (auto* cfg = RuntimeConfig::global()) {
        const json section = cfg->backend_config("llamacpp");
        if (section.contains("custom_engines") && section["custom_engines"].is_object()) {
            const auto& engines = section["custom_engines"];
            if (engines.contains(name) && engines[name].is_object()) {
                const auto& entry = engines[name];
                if (entry.contains("path") && entry["path"].is_string()) {
                    engine.path = entry["path"].get<std::string>();
                }
                if (entry.contains("backend") && entry["backend"].is_string()) {
                    engine.backend = entry["backend"].get<std::string>();
                }
                if (entry.contains("device") && entry["device"].is_string()) {
                    engine.device = entry["device"].get<std::string>();
                }
                if (entry.contains("env") && entry["env"].is_object()) {
                    for (auto it = entry["env"].begin(); it != entry["env"].end(); ++it) {
                        if (it.value().is_string()) {
                            engine.env.emplace_back(it.key(), it.value().get<std::string>());
                        }
                    }
                }
                if (entry.contains("driver") && entry["driver"].is_string()) {
                    engine.driver = entry["driver"].get<std::string>();
                }
                engine.architectures = json_string_array(entry, "architectures");
                engine.tensor_types = json_string_array(entry, "tensor_types");
                engine.valid = !engine.path.empty();
                if (engine.valid) return engine;
            }
        }
    }

    // 2) A backend installed via POST /install, which lands under
    //    <downloaded_bin_dir>/llamacpp/<name>/ and is not in config.json.
    std::error_code ec;
    std::filesystem::path dir =
        std::filesystem::path(lemon::utils::get_downloaded_bin_dir()) / "llamacpp" / name;
#ifdef _WIN32
    std::filesystem::path exe = dir / "llama-server.exe";
#else
    std::filesystem::path exe = dir / "llama-server";
#endif
    if (std::filesystem::exists(exe, ec)) {
        engine.path = lemon::utils::path_to_utf8(exe);
        // Derive the backend, but deliberately leave the device unset: these are
        // official builds that already select their own device, and forcing one
        // makes llama-server abort with "invalid device: <name>" in some
        // environments (observed with rocm-stable + --device ROCm0).
        std::string ignored_device;
        downloaded_engine_backend_device(name, engine.backend, ignored_device);
        engine.valid = true;
    }
    return engine;
}

static bool is_dflash_draft_checkpoint(std::string checkpoint) {
    std::transform(checkpoint.begin(), checkpoint.end(), checkpoint.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    size_t separator = checkpoint.find_last_of("/:\\");
    std::string filename = separator == std::string::npos
                               ? checkpoint
                               : checkpoint.substr(separator + 1);
    return filename.rfind("dflash-", 0) == 0 || filename == "dflash.gguf";
}

static std::string resolve_llamacpp_runtime_args(const ModelInfo& model_info,
                                                 const std::string& custom_args,
                                                 bool merge_args) {
    if (!merge_args) return custom_args;

    std::vector<RuntimeArgDefault> defaults;

    const std::string draft_checkpoint = model_info.checkpoint("draft");
    const bool has_dflash_label =
        std::find(model_info.labels.begin(), model_info.labels.end(), "dflash") !=
        model_info.labels.end();
    const bool is_dflash_draft =
        !draft_checkpoint.empty() && is_dflash_draft_checkpoint(draft_checkpoint);
    const bool uses_mtp =
        std::find(model_info.labels.begin(), model_info.labels.end(), "mtp") !=
        model_info.labels.end();

    if (is_dflash_draft && has_dflash_label) {
        defaults.push_back({"--spec-type draft-dflash", "--spec-type"});
    } else if (uses_mtp) {
        defaults.push_back({"--spec-type draft-mtp", "--spec-type"});
    }

    // An auto slot count also enables the unified KV buffer, which advertises the
    // full ctx_size to every slot instead of dividing it. Pinning the count keeps
    // ctx_size the context a request actually gets.
    defaults.push_back({"--parallel 1", "--parallel", {"-np"}});

    return append_runtime_arg_defaults(custom_args, defaults);
}

static void ensure_preserve_thinking_kwarg(std::vector<std::string>& args) {
    constexpr const char* kFlag = "--chat-template-kwargs";
    constexpr const char kPrefix[] = "--chat-template-kwargs=";
    constexpr size_t kPrefixLen = sizeof(kPrefix) - 1;
    bool found = false;

    auto inject = [](const std::string& raw, std::string& out) -> bool {
        json parsed = json::parse(raw, nullptr, false);
        if (!parsed.is_object() || parsed.contains("preserve_thinking")) {
            return false;
        }
        parsed["preserve_thinking"] = true;
        out = parsed.dump();
        return true;
    };

    for (size_t i = 0; i < args.size(); ++i) {
        if (args[i] == kFlag && i + 1 < args.size()) {
            found = true;
            std::string updated;
            if (inject(args[i + 1], updated)) {
                args[i + 1] = std::move(updated);
            }
            ++i;
        } else if (args[i].rfind(kPrefix, 0) == 0) {
            found = true;
            std::string updated;
            if (inject(args[i].substr(kPrefixLen), updated)) {
                args[i] = std::string(kPrefix) + updated;
            }
        }
    }

    if (!found) {
        args.push_back(kFlag);
        args.push_back(R"({"preserve_thinking":true})");
    }
}

static std::string trim_version_prefix(const std::string& version) {
    if (!version.empty() && version[0] == 'v') {
        return version.substr(1);
    }
    return version;
}

static std::string trim_to_major_minor(const std::string& version) {
    // Trim to MAJOR.MINOR format (e.g., "7.12.0" -> "7.12")
    std::string trimmed = trim_version_prefix(version);
    size_t second_dot = trimmed.find('.', trimmed.find('.') + 1);
    if (second_dot != std::string::npos) {
        return trimmed.substr(0, second_dot);
    }
    return trimmed;
}

static std::string get_therock_version() {
    auto config = JsonUtils::load_from_file(utils::get_resource_path("resources/backend_versions.json"));
    if (!config.contains("therock") || !config["therock"].is_object() ||
        !config["therock"].contains("version") || !config["therock"]["version"].is_string()) {
        throw std::runtime_error("backend_versions.json is missing 'therock.version'");
    }
    return trim_to_major_minor(config["therock"]["version"].get<std::string>());
}

// KEY=VALUE entries from the per-model env option (newline- or ';'-separated).
static std::vector<std::pair<std::string, std::string>> parse_env_entries(const std::string& text) {
    std::vector<std::pair<std::string, std::string>> entries;
    std::string entry;
    auto trim = [](std::string s) {
        const size_t b = s.find_first_not_of(" \t\r\n");
        const size_t e = s.find_last_not_of(" \t\r\n");
        return (b == std::string::npos) ? std::string() : s.substr(b, e - b + 1);
    };
    auto flush = [&]() {
        const size_t eq = entry.find('=');
        if (eq != std::string::npos && eq > 0) {
            std::string key = trim(entry.substr(0, eq));
            std::string val = trim(entry.substr(eq + 1));
            if (!key.empty()) entries.emplace_back(key, val);
        }
        entry.clear();
    };
    for (char c : text) {
        if (c == '\n' || c == ';') flush();
        else entry.push_back(c);
    }
    flush();
    return entries;
}

static bool has_model_label(const ModelInfo& info, const char* label) {
    return std::find(info.labels.begin(), info.labels.end(), label) != info.labels.end();
}

// DFlash2 and DSpark always need their sidecar; Flash-Next MTP may instead live
// inside the trunk GGUF (Qwen3.6-35B-A3B), so only these two require a draft.
static bool speculates_from_draft_checkpoint(const std::string& mode) {
    return mode == "dflash2" || mode == "dspark";
}

InstallParams LlamaCppServer::get_install_params(const std::string& backend, const std::string& version) {
    InstallParams params;

    const std::string resolved_backend = resolve_llamacpp_backend(backend);

    if (resolved_backend == "system") {
        return params; // Return empty params for system backend
    }

    if (resolved_backend == "rocm-stable") {
        params.repo = "lemonade-sdk/llama.cpp";
        std::string therock_ver = get_therock_version();
#ifdef _WIN32
        params.filename = "llama-" + version + "-bin-win-rocm-" + therock_ver + "-x64.zip";
#elif defined(__linux__)
        params.filename = "llama-" + version + "-bin-ubuntu-rocm-" + therock_ver + "-x64.tar.gz";
#else
        throw std::runtime_error("ROCm stable llamacpp is currently supported on Windows and Linux only");
#endif
    } else if (resolved_backend == "rocm-nightly") {
        params.repo = "lemonade-sdk/llamacpp-rocm";
        std::string target_arch =
            SystemInfo::rocm_asset_family(SystemInfo::get_rocm_arch());
        if (target_arch.empty()) {
            throw std::runtime_error(
                SystemInfo::get_unsupported_backend_error("llamacpp", "rocm-nightly")
            );
        }
#ifdef _WIN32
        params.filename = "llama-" + version + "-windows-rocm-" + target_arch + "-x64.zip";
#elif defined(__linux__)
        params.filename = "llama-" + version + "-ubuntu-rocm-" + target_arch + "-x64.zip";
#else
        throw std::runtime_error("ROCm nightly llamacpp only supported on Windows and Linux");
#endif
    } else if (resolved_backend == "cuda") {
        params.repo = "lemonade-sdk/llama.cpp";
        std::string target_arch = SystemInfo::get_cuda_arch();
        if (target_arch.empty()) {
            throw std::runtime_error(
                SystemInfo::get_unsupported_backend_error("llamacpp", "cuda")
            );
        }
        // lemonade-sdk/llama.cpp releases publish per-Compute-Capability binaries
        // and embed the build tag in the asset filename, e.g.
        // llama-b1011-ubuntu-cuda-sm_120-x64.tar.xz.
#ifdef _WIN32
        params.filename = "llama-" + version + "-windows-cuda-" + target_arch + "-x64.7z";
#elif defined(__linux__)
#if defined(__aarch64__)
        params.filename = "llama-" + version + "-ubuntu-cuda-" + target_arch + "-arm64.tar.xz";
#else
        params.filename = "llama-" + version + "-ubuntu-cuda-" + target_arch + "-x64.tar.xz";
#endif
#else
        throw std::runtime_error("CUDA llamacpp is currently supported on Windows and Linux only");
#endif
    } else if (resolved_backend == "metal") {
        params.repo = "ggml-org/llama.cpp";
#ifdef __APPLE__
        params.filename = "llama-" + version + "-bin-macos-arm64.tar.gz";
#else
        throw std::runtime_error("Metal llamacpp only supported on macOS");
#endif
    } else if (resolved_backend == "cpu") {
        params.repo = "ggml-org/llama.cpp";
#ifdef _WIN32
        params.filename = "llama-" + version + "-bin-win-cpu-x64.zip";
#elif defined(__linux__)
#if defined(__aarch64__)
        params.filename = "llama-" + version + "-bin-ubuntu-arm64.tar.gz";
#else
        params.filename = "llama-" + version + "-bin-ubuntu-x64.tar.gz";
#endif
#else
        throw std::runtime_error("CPU llamacpp not supported on this platform");
#endif
    } else {  // vulkan
        params.repo = "ggml-org/llama.cpp";
#ifdef _WIN32
        params.filename = "llama-" + version + "-bin-win-vulkan-x64.zip";
#elif defined(__linux__)
#if defined(__aarch64__)
        params.filename = "llama-" + version + "-bin-ubuntu-vulkan-arm64.tar.gz";
#else
        params.filename = "llama-" + version + "-bin-ubuntu-vulkan-x64.tar.gz";
#endif
#else
        throw std::runtime_error("Vulkan llamacpp only supported on Windows and Linux");
#endif
    }

    return params;
}

LlamaCppServer::LlamaCppServer(const std::string& log_level, ModelManager* model_manager, BackendManager* backend_manager)
    : WrappedServer("llama-server", log_level, model_manager, backend_manager) {
}

LlamaCppServer::~LlamaCppServer() {
    unload();
}

void LlamaCppServer::load(const std::string& model_name,
                         const ModelInfo& model_info,
                         const RecipeOptions& options,
                         bool do_not_upgrade) {
    LOG(INFO, "LlamaCpp") << "Loading model: " << model_name << std::endl;

    LOG(DEBUG, "LlamaCpp") << "Per-model settings: " << options.to_log_string() << std::endl;

    int ctx_size = options.get_option("ctx_size");

    std::string llamacpp_device = options.get_option("llamacpp_device");
    std::string llamacpp_backend_option = options.get_option("llamacpp_backend");
    std::string llamacpp_args = options.get_option("llamacpp_args");
    std::string llamacpp_env = options.get_option("llamacpp_env");

    // Per-model custom engine: a named build from config.json's
    // llamacpp.custom_engines. When set it overrides both the backend choice and
    // the binary path, so models on the same backend type can run different
    // compiled llama.cpp builds.
    const json engine_name_json = options.get_option("llamacpp_engine");
    const std::string llamacpp_engine =
        engine_name_json.is_string() ? engine_name_json.get<std::string>() : std::string();
    const CustomEngine custom_engine = resolve_custom_engine(llamacpp_engine);
    if (!llamacpp_engine.empty() && !custom_engine.valid) {
        throw std::invalid_argument(
            "Unknown llama.cpp engine '" + llamacpp_engine +
            "': not found in config.json llamacpp.custom_engines");
    }

    // A registered engine whose binary is missing (e.g. a packaged config lists
    // engines this install never received) must fail with an actionable message
    // rather than the OS-level "cannot find the file" from CreateProcess.
    if (custom_engine.valid) {
        std::error_code ec;
        if (!std::filesystem::exists(lemon::utils::path_from_utf8(custom_engine.path), ec)) {
            throw std::invalid_argument(
                "llama.cpp engine '" + llamacpp_engine + "' is not installed: '" +
                custom_engine.path +
                "' was not found. Download engine-*_gfx1151_win.zip from the GitHub Releases "
                "page and extract it into the app's engines folder, or pick another engine "
                "for this model.");
        }
    }

    if (custom_engine.valid && !custom_engine.backend.empty()) {
        llamacpp_backend_option = custom_engine.backend;
    }
    std::string llamacpp_backend = resolve_llamacpp_backend(llamacpp_backend_option);
    if (custom_engine.valid && llamacpp_device.empty() && !custom_engine.device.empty()) {
        llamacpp_device = custom_engine.device;
    }

    // The selected backend decides which devices exist. Drop a device inherited
    // from a different engine/backend so llama-server does not abort with
    // "invalid device" after the model's engine is switched.
    if (!device_valid_for_backend(llamacpp_device, llamacpp_backend)) {
        LOG(WARNING, "LlamaCpp") << "Ignoring device '" << llamacpp_device
                                 << "': not valid for backend " << llamacpp_backend << std::endl;
        llamacpp_device = custom_engine.valid ? custom_engine.device : std::string();
    }
    {
        const std::string args_device = device_value_in_args(llamacpp_args);
        if (!args_device.empty() && !device_valid_for_backend(args_device, llamacpp_backend)) {
            LOG(WARNING, "LlamaCpp") << "Removing --device " << args_device
                                     << " from llamacpp_args: not valid for backend "
                                     << llamacpp_backend << std::endl;
            llamacpp_args = strip_device_tokens(llamacpp_args);
        }
    }

    RuntimeConfig::validate_backend_choice("llamacpp", llamacpp_backend_option);

    LOG(INFO, "LlamaCpp") << "Using LlamaCpp Backend: " << llamacpp_backend
                          << (custom_engine.valid ? (" (engine: " + llamacpp_engine + ")") : "")
                          << std::endl;

    bool use_gpu = (llamacpp_backend != "cpu");

    // Update device type based on the actual backend selected.
    device_type_ = use_gpu ? DEVICE_GPU : DEVICE_CPU;

    // Install llama-server if needed (use per-model backend). A custom engine
    // ships its own binary and DLLs, so lemonade never installs it.
    if (!custom_engine.valid) {
        backend_manager_->install_backend(llamacpp::spec()->recipe, llamacpp_backend);
    }

    // Use pre-resolved GGUF path. Skipped for hf_load models because llama-server
    // sources the weights itself via -hf; those models may not have local files.
    std::string gguf_path = model_info.resolved_path();
    if (gguf_path.empty() && !model_info.extra<bool>("hf_load", false)) {
        throw std::runtime_error("GGUF file not found for checkpoint: " + model_info.checkpoint());
    }

    if (!gguf_path.empty()) {
        LOG(DEBUG, "LlamaCpp") << "Using GGUF: " << gguf_path << std::endl;
    }

    // Get mmproj path for vision models and drafter path for mtp or other drafting strategies
    std::string mmproj_path = model_info.resolved_path("mmproj");
    std::string draft_path = model_info.resolved_path("draft");

    port_ = choose_port();

    std::string executable = custom_engine.valid
        ? custom_engine.path
        : BackendUtils::get_backend_binary_path(*llamacpp::spec(), llamacpp_backend);

    // A named engine whose driver is not llama.cpp runs the same model files on a
    // different program with its own command line (see engine_driver.h). The
    // engine record, resolved paths, port and executable above are shared, so
    // everything below this point is llama-server specific.
    if (custom_engine.valid && custom_engine.driver == engine_driver::kHalowin) {
        // HaloWin keeps a two-process topology (qwenox engine + OpenAI front-end)
        // plus its own QWENOX_* tuning surface, all of which the halowin backend
        // already implements: delegate the lifecycle and the requests to it.
        halowin_delegate_ =
            std::make_unique<HalowinServer>(log_level_, model_manager_, backend_manager_);
        halowin_delegate_->set_bin_dir(
            utils::path_to_utf8(utils::path_from_utf8(custom_engine.path).parent_path()));
        halowin_delegate_->load(model_name, model_info, options, do_not_upgrade);
        engine_driver_ = engine_driver::kHalowin;
        return;
    }

    if (custom_engine.valid && custom_engine.driver != engine_driver::kLlamacpp) {
        if (custom_engine.driver != engine_driver::kGufo) {
            throw std::invalid_argument(
                "Engine '" + llamacpp_engine + "' declares unknown driver '" +
                custom_engine.driver + "' (expected '" + engine_driver::kLlamacpp + "', '" +
                engine_driver::kGufo + "' or '" + engine_driver::kHalowin + "')");
        }
        engine_driver::validate_model(llamacpp_engine, custom_engine.architectures,
                                      custom_engine.tensor_types, gguf_path, model_name);

        auto option_text = [&](const char* key) -> std::string {
            if (!options.has_option(key)) return "";
            const json value = options.get_option(key);
            if (value.is_string()) return value.get<std::string>();
            return value.is_null() ? std::string() : value.dump();
        };

        // gufo names its speculative mode explicitly; the model's labels carry it.
        // A model whose MTP block lives inside the trunk GGUF (Qwen3.6-35B-A3B)
        // has the label but no draft sidecar: gufo then drafts from the trunk.
        std::string speculative_mode;
        if (has_model_label(model_info, "dflash")) speculative_mode = "dflash2";
        else if (has_model_label(model_info, "dspark")) speculative_mode = "dspark";
        else if (has_model_label(model_info, "mtp")) speculative_mode = "mtp";
        if (draft_path.empty() && speculative_mode.empty() == false &&
            speculates_from_draft_checkpoint(speculative_mode)) {
            LOG(WARNING, "LlamaCpp")
                << "Model '" << model_name << "' is labeled '" << speculative_mode
                << "' but has no draft checkpoint; serving autoregressively" << std::endl;
            speculative_mode.clear();
        } else if (!draft_path.empty() && speculative_mode.empty()) {
            LOG(WARNING, "LlamaCpp")
                << "Model '" << model_name << "' carries a draft checkpoint but no "
                << "mtp/dflash/dspark label; serving autoregressively" << std::endl;
        }

        engine_driver::GufoLaunchSpec spec;
        spec.model_path = gguf_path;
        spec.served_model_name = model_name;
        spec.mmproj_path = mmproj_path;
        spec.draft_path = draft_path;
        spec.speculative_mode = speculative_mode;
        spec.ctx_size = ctx_size;
        spec.sessions = option_text("gufo_sessions");
        spec.think = option_text("gufo_think");
        spec.extra_args = option_text("gufo_args");
        spec.port = port_;

        const std::vector<std::string> engine_args = engine_driver::build_gufo_args(spec);

        // Engine env first, then the per-model box so a model can override it. The
        // llama.cpp-specific runtime plumbing (TheRock staging, OCL_SET_SVM_SIZE,
        // LD_LIBRARY_PATH) stays in the llama.cpp path below: this engine ships
        // its own runtime beside the executable.
        std::vector<std::pair<std::string, std::string>> engine_env = custom_engine.env;
        for (auto& kv : parse_env_entries(llamacpp_env)) {
            engine_env.push_back(kv);
        }

        auto engine_flag = [&](const char* flag) -> std::string {
            for (std::size_t i = 0; i + 1 < engine_args.size(); ++i) {
                if (engine_args[i] == flag) return engine_args[i + 1];
            }
            return "";
        };
        LOG(INFO, "LlamaCpp") << "Engine settings: context="
                              << (engine_flag("--context").empty() ? "native" : engine_flag("--context"))
                              << " sessions="
                              << (engine_flag("--sessions").empty() ? "1" : engine_flag("--sessions"))
                              << " speculative=" << (speculative_mode.empty() ? "ar" : speculative_mode)
                              << " vision=" << (mmproj_path.empty() ? "off" : "on") << std::endl;
        if (is_debug()) {
            std::string joined;
            for (const auto& arg : engine_args) joined += " " + arg;
            LOG(DEBUG, "LlamaCpp") << "Engine argv:" << joined << std::endl;
        }

        std::string process_executable = executable;
        std::string working_dir;
        fs::path executable_path = fs::absolute(fs::path(executable));
        process_executable = path_to_utf8(executable_path);
        working_dir = path_to_utf8(executable_path.parent_path());

        LOG(INFO, "LlamaCpp") << "Starting engine '" << llamacpp_engine << "' (driver: "
                              << custom_engine.driver << ", " << process_executable << ") for "
                              << gguf_path << " on port " << port_ << std::endl;

        const bool inherit_engine_output = (log_level_ == "info") || is_debug();
        set_process_handle(
            ProcessManager::start_process(process_executable, engine_args, working_dir,
                                          inherit_engine_output, true, engine_env),
            process_executable, engine_args);

        if (!wait_for_ready(engine_driver::readiness_endpoint(custom_engine.driver))) {
            const ProcessHandle handle = consume_process_handle_for_cleanup();
            if (has_process_handle(handle)) {
                ProcessManager::stop_process(handle);
            }
            throw std::runtime_error("Engine '" + llamacpp_engine + "' failed to start");
        }

        engine_driver_ = custom_engine.driver;
        LOG(INFO, "LlamaCpp") << "Engine '" << llamacpp_engine << "' is ready on port "
                              << get_backend_port() << std::endl;
        LOG(DEBUG, "LlamaCpp") << "Model loaded on port " << get_backend_port() << std::endl;
        return;
    }

    bool supports_embeddings = (model_info.type == ModelType::EMBEDDING);
    bool supports_reranking = (model_info.type == ModelType::RERANKING);

    // For embedding models, use a larger context size to support longer individual
    // strings. Embedding requests can include multiple strings in a batch, and each
    // string needs to fit within the context window.
    if (supports_embeddings && ctx_size < EMBEDDING_CTX_SIZE) {
        ctx_size = EMBEDDING_CTX_SIZE;
    }

    // Build command arguments while tracking reserved flags. The user's custom
    // args are parsed up front so managed flags can defer to hand-written ones.
    std::vector<std::string> args;
    std::set<std::string> reserved_flags;
    const std::vector<std::string> user_arg_tokens = parse_custom_args(llamacpp_args);

    // hf_load delegates model+mmproj resolution to llama-server's -hf flag. This
    // is required for models like Qwen2.5-Omni where the manual -m + --mmproj
    // path rejects audio content parts in /v1/chat/completions — the -hf path
    // drives the dual-clip (vision+audio) context correctly.
    if (model_info.extra<bool>("hf_load", false)) {
        push_arg(args, reserved_flags, "-hf", model_info.checkpoint(),
                 std::vector<std::string>{"--hf-repo", "-mr", "--hf-file", "-mf"});
    } else {
        push_arg(args, reserved_flags, "-m", gguf_path, std::vector<std::string>{"--model"});
    }
    push_managed_arg(args, reserved_flags, user_arg_tokens, "--ctx-size",
                     std::to_string(ctx_size), std::vector<std::string>{"-c"});

    const bool user_device =
        custom_args_has_any(user_arg_tokens, "--device", {"-dev"});
    if (!llamacpp_device.empty() && !user_device) {
        BackendUtils::validate_device_backend_match(llamacpp_backend, llamacpp_device);
        push_arg(args, reserved_flags, "--device", llamacpp_device);
    }
    if (!user_device) {
        push_reserved(reserved_flags, "--device", std::vector<std::string>{"-dev"});
    }

    push_arg(args, reserved_flags, "--port", std::to_string(port_));
    push_managed_flag(args, reserved_flags, user_arg_tokens, "--jinja",
                      std::vector<std::string>{"--no-jinja"});
    push_managed_flag(args, reserved_flags, user_arg_tokens, "--metrics");

    LOG(DEBUG, "LlamaCpp") << "Using backend: " << llamacpp_backend << "\n"
            << "[LlamaCpp] Use GPU: " << (use_gpu ? "true" : "false") << std::endl;

    // Add mmproj file if present (for vision models). Skip when hf_load is set —
    // llama-server resolves the mmproj companion itself from the HF repo.
    if (!mmproj_path.empty() && !model_info.extra<bool>("hf_load", false)) {
        push_arg(args, reserved_flags, "--mmproj", mmproj_path);
        if (!use_gpu) {
            LOG(DEBUG, "LlamaCpp") << "Skipping mmproj argument since GPU mode is not enabled" << std::endl;
            push_arg(args, reserved_flags, "--no-mmproj-offload");
        }
    }
    push_reserved(reserved_flags, "--mmproj", std::vector<std::string>{"-mm", "-mmu", "--mmproj-url", "--no-mmproj", "--mmproj-auto", "--no-mmproj-auto"});

    const bool has_dflash_label =
        std::find(model_info.labels.begin(), model_info.labels.end(), "dflash") != model_info.labels.end();
    const bool is_dflash_draft =
        !draft_path.empty() && is_dflash_draft_checkpoint(model_info.checkpoint("draft"));
    const bool use_draft_checkpoint =
        !draft_path.empty() && (!is_dflash_draft || has_dflash_label);

    if (use_draft_checkpoint) {
        push_arg(args, reserved_flags, "--model-draft", draft_path);
    }
    push_reserved(reserved_flags, "--model-draft", std::vector<std::string>{"-md", "--spec-draft-model"});

    // Add embeddings support if the model supports it
    if (supports_embeddings) {
        LOG(INFO, "LlamaCpp") << "Model supports embeddings, adding --embeddings flag" << std::endl;
        push_arg(args, reserved_flags, "--embeddings");
    }
    push_reserved(reserved_flags, "--embeddings", std::vector<std::string>{"--embedding"});

    // Add reranking support if the model supports it
    if (supports_reranking) {
        LOG(INFO, "LlamaCpp") << "Model supports reranking, adding --reranking flag" << std::endl;
        push_arg(args, reserved_flags, "--reranking");
    }
    push_reserved(reserved_flags, "--reranking", std::vector<std::string>{"--rerank"});

    // Validate and append custom arguments
    if (!llamacpp_args.empty()) {
        std::string validation_error = validate_custom_args(llamacpp_args, reserved_flags);
        if (!validation_error.empty()) {
            throw std::invalid_argument(
                "Invalid custom llama-server arguments:\n" + validation_error
            );
        }

        LOG(DEBUG, "LlamaCpp") << "Adding custom arguments: " << llamacpp_args << std::endl;
        std::vector<std::string> custom_args_vec = parse_custom_args(llamacpp_args);
        args.insert(args.end(), custom_args_vec.begin(), custom_args_vec.end());
    }

    if (!supports_embeddings && !supports_reranking) {
        ensure_preserve_thinking_kwarg(args);
    }

    LOG(INFO, "LlamaCpp") << "Starting llama-server..." << std::endl;

    // For ROCm on Linux, set LD_LIBRARY_PATH to include the ROCm library directory
    std::vector<std::pair<std::string, std::string>> env_vars;
#ifndef _WIN32
    if (is_llamacpp_rocm_backend(llamacpp_backend)) {
        // Get the directory containing the executable (where ROCm .so files are)
        fs::path exe_dir = fs::path(executable).parent_path();
        std::string lib_path = exe_dir.string();

        if (llamacpp_backend == "rocm-stable" && !custom_engine.valid) {
            std::string rocm_arch = SystemInfo::get_rocm_arch();
            if (!rocm_arch.empty()) {
                std::string therock_dirs = BackendUtils::join_runtime_dirs(
                    BackendUtils::get_therock_lib_paths(rocm_arch));
                if (!therock_dirs.empty()) {
                    lib_path = therock_dirs + ":" + lib_path;
                }
            }
        }

        // Preserve existing LD_LIBRARY_PATH if it exists
        const char* existing_ld_path = std::getenv("LD_LIBRARY_PATH");
        if (existing_ld_path && strlen(existing_ld_path) > 0) {
            lib_path = lib_path + ":" + std::string(existing_ld_path);
        }

        env_vars.push_back({"LD_LIBRARY_PATH", lib_path});
        LOG(DEBUG, "LlamaCpp") << "Setting LD_LIBRARY_PATH=" << lib_path << std::endl;
    } else if (is_llamacpp_cuda_backend(llamacpp_backend)) {
        // The llama.cpp-builds Linux tarballs ship the bundled CUDA runtime
        // (libcudart.so, libcublas.so, etc.) alongside llama-server, so add the
        // executable's directory to LD_LIBRARY_PATH like we do for ROCm.
        fs::path exe_dir = fs::path(executable).parent_path();
        std::string lib_path = exe_dir.string();

        const char* existing_ld_path = std::getenv("LD_LIBRARY_PATH");
        if (existing_ld_path && strlen(existing_ld_path) > 0) {
            lib_path = lib_path + ":" + std::string(existing_ld_path);
        }

        env_vars.push_back({"LD_LIBRARY_PATH", lib_path});
        LOG(DEBUG, "LlamaCpp") << "Setting LD_LIBRARY_PATH=" << lib_path << std::endl;
    }
#else
    // For ROCm on Windows with gfx1151, set OCL_SET_SVMSIZE
    // This is a patch to enable loading larger models
    if (is_llamacpp_rocm_backend(llamacpp_backend)) {
        std::string new_path;

        if (llamacpp_backend == "rocm-stable" && !custom_engine.valid) {
            std::string rocm_arch = SystemInfo::get_rocm_arch();
            if (!rocm_arch.empty()) {
                // Prepend ALL TheRock runtime dirs (not just _rocm_sdk_core/bin) so
                // HIP + BLAS DLLs resolve; _rocm_sdk_core/bin alone → STATUS_DLL_NOT_FOUND.
                std::string therock_dirs = BackendUtils::join_runtime_dirs(
                    BackendUtils::get_therock_lib_paths(rocm_arch));
                if (!therock_dirs.empty()) {
                    new_path = therock_dirs;
                }
            }
        }

        if (!new_path.empty()) {
            const char* existing_path = std::getenv("PATH");
            if (existing_path && strlen(existing_path) > 0) {
                new_path += ";" + std::string(existing_path);
            }
            env_vars.push_back({"PATH", new_path});
        }

        // Windows DLL search order checks System32 BEFORE PATH, so a stale
        // System32 amdhip64_7.dll shadows the TheRock runtime on PATH. Copying
        // to the exe directory overrides both.
        if (llamacpp_backend == "rocm-stable" && !custom_engine.valid) {
            std::string rocm_arch = SystemInfo::get_rocm_arch();
            if (!rocm_arch.empty()) {
                BackendUtils::stage_therock_hip_runtime(
                    rocm_arch, fs::path(executable).parent_path());
            }
        }

        std::string arch = lemon::SystemInfo::get_rocm_arch();
        if ((arch == "gfx1151") || (arch == "gfx1152")){
            env_vars.push_back({"OCL_SET_SVM_SIZE", "262144"});
            LOG(DEBUG, "LlamaCpp") << "Setting OCL_SET_SVM_SIZE=262144 for gfx1151/gfx1152 (enables loading larger models)" << std::endl;
        }
    } else if (is_llamacpp_cuda_backend(llamacpp_backend)) {
        // CUDA Windows builds bundle cudart64_*.dll, cublas64_*.dll, etc. next to
        // llama-server.exe. Prepend the executable directory to PATH so the loader
        // resolves them before any system-wide CUDA install.
        fs::path exe_dir = fs::absolute(fs::path(executable)).parent_path();
        std::string new_path = path_to_utf8(exe_dir);

        const char* existing_path = std::getenv("PATH");
        if (existing_path && strlen(existing_path) > 0) {
            new_path += ";" + std::string(existing_path);
        }
        env_vars.push_back({"PATH", new_path});
        LOG(DEBUG, "LlamaCpp") << "Prepending CUDA exe dir to PATH: " << path_to_utf8(exe_dir) << std::endl;
    }
#endif

    if (is_llamacpp_cuda_backend(llamacpp_backend)) {
        std::string existing_llama_device = utils::get_environment_variable_utf8("LLAMA_ARG_DEVICE");
        const bool has_llama_device_override = !existing_llama_device.empty();

        bool skip_visible_devices = false;
        if (!llamacpp_device.empty()) {
            LOG(INFO, "LlamaCpp")
                << "Using explicit llama.cpp CUDA device selection: " << llamacpp_device
                << std::endl;
            skip_visible_devices = true;
        } else if (has_llama_device_override) {
            LOG(INFO, "LlamaCpp")
                << "Respecting existing LLAMA_ARG_DEVICE=" << existing_llama_device
                << std::endl;
            skip_visible_devices = true;
        }
        BackendUtils::apply_cuda_env_vars(env_vars, "LlamaCpp", skip_visible_devices);
    }

#ifdef __APPLE__
    // Forward GGML_METAL_NO_RESIDENCY to llama-server if set in the parent
    // environment. Metal residency sets crash on paravirtualized GPUs (e.g.
    // GitHub Actions macOS runners with MTLGPUFamilyApple5).
    const char* no_residency = std::getenv("GGML_METAL_NO_RESIDENCY");
    if (no_residency) {
        env_vars.push_back({"GGML_METAL_NO_RESIDENCY", no_residency});
        LOG(DEBUG, "LlamaCpp") << "Forwarding GGML_METAL_NO_RESIDENCY=" << no_residency << std::endl;
    }

    // Ensure HOME is set in the child. llama.cpp b8884+ (libllama-common's
    // fs_get_cache_directory / hf_cache::migrate_old_cache_to_hf_cache)
    // calls getenv("HOME") during CLI arg parsing and passes the result
    // straight into std::string without a NULL check, segfaulting when
    // HOME is unset. LaunchDaemons installed at /Library/LaunchDaemons/
    // get a minimal env from launchd and do not inherit HOME, so llama-server
    // crashes before the model ever loads. Terminal/sudo spawns preserve
    // HOME and do not hit this.
    //
    // Upstream fix in flight: https://github.com/ggml-org/llama.cpp/pull/22263
    // Once that PR merges and lemonade's pinned llama.cpp version (in
    // src/cpp/resources/backend_versions.json) includes it, this HOME
    // fallback can be deleted.
    const char* home = std::getenv("HOME");
    if (!home || home[0] == '\0') {
        struct passwd* pw = getpwuid(getuid());
        std::string fallback_home = (pw && pw->pw_dir) ? pw->pw_dir : "/var/root";
        env_vars.push_back({"HOME", fallback_home});
        LOG(DEBUG, "LlamaCpp") << "Parent HOME unset; setting child HOME=" << fallback_home << std::endl;
    }
#endif

    // Merge environment variables declared by the custom engine (e.g. a plugin
    // path such as ROCMFPX_PLUGIN_PATH). Appended last so they win over the
    // generic backend defaults above.
    if (custom_engine.valid) {
        for (const auto& kv : custom_engine.env) {
            env_vars.push_back(kv);
        }
    }

    // Per-model environment variables from the llamacpp_env option (KEY=VALUE per line or
    // ';'-separated). Applied after the engine's env so a model can override the engine.
    for (auto& kv : parse_env_entries(llamacpp_env)) {
        env_vars.push_back(kv);
    }

    // Start process (inherit output if debug logging enabled, filter health check spam)
    // Keep llama-server output visible at info log level.
    std::string process_executable = executable;
    std::string working_dir;
#ifdef _WIN32
    // Avoid inheriting a protected launcher cwd while keeping Linux/macOS behavior unchanged.
    fs::path executable_path = fs::absolute(fs::path(executable));
    process_executable = path_to_utf8(executable_path);
    working_dir = path_to_utf8(executable_path.parent_path());
#endif

    bool inherit_llama_output = (log_level_ == "info") || is_debug();
    set_process_handle(ProcessManager::start_process(
        process_executable, args, working_dir, inherit_llama_output, true, env_vars),
        process_executable, args);

    if (!wait_for_ready("/health")) {
        const ProcessHandle handle = consume_process_handle_for_cleanup();
        if (has_process_handle(handle)) {
            ProcessManager::stop_process(handle);
        }
        throw std::runtime_error("llama-server failed to start");
    }

    LOG(DEBUG, "LlamaCpp") << "Model loaded on port " << get_backend_port() << std::endl;
}

void LlamaCppServer::unload() {
    if (halowin_delegate_) {
        halowin_delegate_->unload();
        halowin_delegate_.reset();
        return;
    }
    stop_backend_watchdog();
    LOG(INFO, "LlamaCpp") << "Unloading model..." << std::endl;

    const ProcessHandle handle = consume_process_handle_for_cleanup();
    if (has_process_handle(handle)) {
        ProcessManager::stop_process(handle);
    }
}

bool LlamaCppServer::is_backend_alive() const {
    if (halowin_delegate_) return halowin_delegate_->is_backend_alive();
    return WrappedServer::is_backend_alive();
}

bool LlamaCppServer::downsize() {
    if (engine_driver_ != engine_driver::kLlamacpp) {
        // Erasing KV cache is a llama-server route (/slots); engines without it
        // are treated as already downsized rather than failing maintenance.
        return true;
    }
    LOG(INFO, "LlamaCpp") << "Downsizing model by erasing KV cache..." << std::endl;
    try {
        json slots = get_slots();
        if (slots.is_array()) {
            for (const auto& slot : slots) {
                if (slot.contains("id") && slot["id"].is_number()) {
                    int id = slot["id"].get<int>();
                    slots_action(id, "erase", json::object());
                }
            }
        } else if (slots.contains("id")) {
            slots_action(slots["id"].get<int>(), "erase", json::object());
        }
        return true;
    } catch (const std::exception& e) {
        LOG(ERROR, "LlamaCpp") << "Failed to downsize model: " << e.what() << std::endl;
        return false;
    }
}

json LlamaCppServer::normalize_response_model(json response, const json& request) const {
    if (response.is_object() && response.contains("model")) {
        response["model"] = request.value("model", get_model_name());
    }
    return response;
}

json LlamaCppServer::with_engine_model_name(const json& request) const {
    if (!engine_driver::rewrites_request_model(engine_driver_)) {
        return request;
    }
    const std::string served = get_model_name();
    if (served.empty() || request.value("model", std::string()) == served) {
        return request;
    }
    json modified = request;
    modified["model"] = served;
    return modified;
}

json LlamaCppServer::chat_completion(const json& request) {
    if (halowin_delegate_) return halowin_delegate_->chat_completion(request);
    return normalize_response_model(
        forward_request("/v1/chat/completions",
                        llamacpp::sanitize_tool_schema_limits(
                            JsonUtils::with_legacy_max_tokens_alias(
                                with_engine_model_name(request)))),
        request);
}

json LlamaCppServer::completion(const json& request) {
    if (halowin_delegate_) return halowin_delegate_->completion(request);
    return normalize_response_model(
        forward_request("/v1/completions",
                        JsonUtils::with_legacy_max_tokens_alias(
                            with_engine_model_name(request))),
        request);
}

json LlamaCppServer::embeddings(const json& request) {
    return forward_request("/v1/embeddings", with_engine_model_name(request));
}

json LlamaCppServer::reranking(const json& request) {
    return forward_request("/v1/rerank", with_engine_model_name(request));
}

json LlamaCppServer::get_slots() {
    return forward_get_request("/slots");
}

json LlamaCppServer::slots_action(int slot_id, const std::string& action, const json& request_body) {
    return forward_request("/slots/" + std::to_string(slot_id) + "?action=" + action, request_body);
}

json LlamaCppServer::tokenize(const json& request_body) {
    return forward_request("/tokenize", request_body);
}

json LlamaCppServer::responses(const json& request) {
    if (halowin_delegate_) return halowin_delegate_->responses(request);
    return normalize_response_model(
        forward_request("/v1/responses",
                        llamacpp::sanitize_tool_schema_limits(request)),
        request);
}

void LlamaCppServer::forward_streaming_request(const std::string& endpoint,
                                               const std::string& request_body,
                                               httplib::DataSink& sink,
                                               bool sse,
                                               long timeout_seconds,
                                               TelemetryCallback telemetry_callback) {
    if (halowin_delegate_) {
        halowin_delegate_->forward_streaming_request(
            endpoint, request_body, sink, sse, timeout_seconds, telemetry_callback);
        return;
    }
    std::string body = request_body;
    if (endpoint == "/v1/chat/completions" || endpoint == "/v1/responses") {
        json request = json::parse(request_body, nullptr, false);
        if (!request.is_discarded()) {
            if (endpoint == "/v1/chat/completions") {
                JsonUtils::add_legacy_max_tokens_alias(request);
            }
            if (engine_driver::rewrites_request_model(engine_driver_) &&
                !get_model_name().empty()) {
                request["model"] = get_model_name();
            }
            body = llamacpp::sanitize_tool_schema_limits(std::move(request)).dump();
        }
    }

    WrappedServer::forward_streaming_request(
        endpoint, body, sink, sse, timeout_seconds, telemetry_callback);
}

} // namespace backends
} // namespace lemon

namespace lemon {
namespace backends {
namespace llamacpp {

std::unique_ptr<WrappedServer> create(const BackendContext& ctx) {
    return make_server<LlamaCppServer>(ctx);
}

namespace {
std::string system_llamacpp_version() {
    std::string output;
    #ifdef _WIN32
    std::string command = "llama-server --version 2>NUL";
    int rc = lemon::utils::ProcessManager::run_command(command, output);
    #else
    FILE* pipe = popen("llama-server --version 2>/dev/null", "r");
    if (!pipe) {
        return "unknown";
    }

    char buffer[256];
    if (fgets(buffer, sizeof(buffer), pipe) != nullptr) {
        output = buffer;
    }

    pclose(pipe);
    #endif

    // Parse version from output like "version: 3432 (e2b2a632)" or "llama.cpp version b3432"
    if (!output.empty()) {
        // Try to find a version number
        std::regex version_regex(R"(version:\s*(\d+)|version\s+b?(\d+))");
        std::smatch match;
        if (std::regex_search(output, match, version_regex)) {
            for (size_t i = 1; i < match.size(); ++i) {
                if (match[i].matched) {
                    return "b" + match[i].str();
                }
            }
        }
        return "detected";
    }

    return "unknown";
}


bool is_ggml_hip_plugin_available() {
#ifdef __linux__
    // Allow distros/packagers that install outside the FHS paths below
    // (e.g. NixOS, custom prefixes) to point directly at libggml-hip.so.
    if (detail::ggml_hip_env_override_available()) {
        return true;
    }

    // A self-built llama.cpp resolved from PATH ships libggml-hip.so next to
    // the binary (build tree) or in a sibling lib/ directory (installed tree).
    // find_executable_in_path() returns the bare name on POSIX, so walk PATH
    // here to recover the directory the binary actually lives in.
    if (const char* path_env = std::getenv("PATH"); path_env && *path_env) {
        if (detail::ggml_hip_plugin_near_llama_server(path_env)) {
            return true;
        }
    }

    // On Linux x86_64, check common system library paths for the HIP plugin
    std::vector<std::string> possible_paths = {
        // Debian/Ubuntu multiarch path (most common)
        "/usr/lib/x86_64-linux-gnu/ggml/backends0/libggml-hip.so",
        // Arch package paths
        "/usr/lib/libggml-hip.so",
        "/usr/lib/ggml/libggml-hip.so",
        "/usr/lib64/ggml/libggml-hip.so",
        // Standard Linux paths
        "/usr/lib/ggml/backends0/libggml-hip.so",
        "/usr/lib64/ggml/backends0/libggml-hip.so"
    };

    for (const auto& path : possible_paths) {
        if (fs::exists(path)) {
            return true;
        }
    }
#endif

    return false;
}


// llamacpp model-management behavior: GGUF metadata + capability labels.
class LlamaCppOps : public BackendOps {
public:
    void resolve_runtime_options(const ModelInfo& info, RecipeOptions& options) const override {
        const json merge_args_value = options.get_option("merge_args");
        const bool merge_args =
            merge_args_value.is_boolean() ? merge_args_value.get<bool>() : true;
        const json custom_args_value = options.get_option("llamacpp_args");
        const std::string custom_args =
            custom_args_value.is_string() ? custom_args_value.get<std::string>() : "";
        options.set_option(
            "llamacpp_args",
            resolve_llamacpp_runtime_args(info, custom_args, merge_args));
    }

    void populate_metadata(ModelInfo& info, const BackendOpsContext&) const override {
        const std::string gguf_path = info.resolved_path();
        if (gguf_path.size() < 5) {
            return;
        }
        std::string ext = gguf_path.substr(gguf_path.size() - 5);
        std::transform(ext.begin(), ext.end(), ext.begin(), ::tolower);
        if (ext != ".gguf") {
            return;
        }
        std::error_code ec;
        if (!std::filesystem::exists(lemon::utils::path_from_utf8(gguf_path), ec)) {
            return;
        }
        GgufMetadata meta;
        if (!read_gguf_metadata(meta, gguf_path)) {
            return;
        }
        info.max_context_window = meta.context_length;
        info.gguf = std::move(meta);
        // GGUF vision/tool metadata are LLM capabilities. Don't apply them to
        // embedding/reranking models, or labels like tool-calling would
        // reclassify the model away from its endpoint type.
        if (info.type == ModelType::LLM) {
            apply_gguf_capability_labels(info.labels, info.gguf.caps);
        }
    }

    std::string resolve_checkpoint_path(const ModelInfo& info,
                                        const CheckpointResolveContext& ctx) const override {
        // The main checkpoint is a GGUF file (with sharding/variant resolution);
        // auxiliary checkpoints (mmproj, …) use the shared default.
        if (ctx.type == "main") {
            return resolve_gguf_path(ctx.model_cache_path, ctx.variant);
        }
        return BackendOps::resolve_checkpoint_path(info, ctx);
    }

    std::string find_imported_checkpoint(const std::string& import_dir) const override {
        // The primary artifact is the (non-mmproj) GGUF file.
        return resolve_gguf_path(import_dir, "");
    }

    std::string validate_registration_checkpoint(const std::string& checkpoint) const override {
        // A GGUF checkpoint must name its quant via CHECKPOINT:VARIANT.
        std::string lower = checkpoint;
        std::transform(lower.begin(), lower.end(), lower.begin(), ::tolower);
        if (lower.find("gguf") != std::string::npos &&
            checkpoint.find(':') == std::string::npos) {
            return "You are required to provide a 'variant' in the checkpoint field when "
                   "registering a GGUF model. The variant is provided as CHECKPOINT:VARIANT. "
                   "For example: Qwen/Qwen2.5-Coder-3B-Instruct-GGUF:Q4_0 or "
                   "Qwen/Qwen2.5-Coder-3B-Instruct-GGUF:qwen2.5-coder-3b-instruct-q4_0.gguf";
        }
        return "";
    }

    std::string validate_checkpoint_file(const std::string& resolved_path) const override {
        // A .gguf file in the cache must start with the GGUF magic, else it's a
        // truncated/corrupt download and the model is not really present.
        std::error_code ec;
        std::filesystem::path p = lemon::utils::path_from_utf8(resolved_path);
        if (std::filesystem::is_directory(p, ec)) {
            return "";
        }
        std::string ext = resolved_path.size() >= 5 ? resolved_path.substr(resolved_path.size() - 5) : "";
        std::transform(ext.begin(), ext.end(), ext.begin(), ::tolower);
        if (ext != ".gguf") {
            return "";
        }
        std::ifstream in(p, std::ios::binary);
        char magic[4] = {};
        in.read(magic, sizeof(magic));
        bool ok = in.gcount() == static_cast<std::streamsize>(sizeof(magic)) &&
                  magic[0] == 'G' && magic[1] == 'G' && magic[2] == 'U' && magic[3] == 'F';
        return ok ? "" : "Invalid GGUF cache file";
    }

    std::string resolve_version(const std::string& backend,
                                const std::string& file_version) const override {
        // The PATH-installed "system" llama-server has no version.txt; query it.
        if (backend == "system") {
            return system_llamacpp_version();
        }
        return file_version;
    }

    InstallCheck check_install(const std::string& backend, bool binary_found) const override {
        // The system llama-server also needs the ggml HIP plugin for ROCm GPU
        // acceleration when an AMD GPU (KFD) is present.
        if (binary_found && backend == "system") {
#ifdef __linux__
            if (std::filesystem::exists("/sys/class/kfd") && !is_ggml_hip_plugin_available()) {
                return {false, "HIP plugin libggml-hip.so not installed"};
            }
#endif
        }
        return {binary_found, ""};
    }
};
}  // namespace

const BackendSpec* spec() { return make_spec<LlamaCppServer>(descriptor); }
const BackendOps* ops() { return single_ops<LlamaCppOps>(); }
}  // namespace llamacpp
}  // namespace backends
}  // namespace lemon
