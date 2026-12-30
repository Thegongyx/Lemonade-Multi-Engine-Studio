#ifdef _WIN32
#include <winsock2.h>
#include <ws2tcpip.h>
#else
#include <arpa/inet.h>
#include <fcntl.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>
#endif

#include "lemon/backends/halowin/halowin_server.h"
#include "lemon/backends/halowin/halowin.h"
#include "lemon/backends/backend_ops.h"
#include "lemon/backends/backend_registry.h"
#include "lemon/backends/backend_utils.h"
#include "lemon/backends/install_staging.h"
#include "lemon/error_types.h"
#include "lemon/model_manager.h"
#include "lemon/runtime_config.h"
#include "lemon/utils/http_client.h"
#include "lemon/utils/path_utils.h"
#include "lemon/utils/process_manager.h"

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <stdexcept>
#include <thread>
#include <utility>
#include <vector>

#include <lemon/utils/aixlog.hpp>

namespace fs = std::filesystem;

namespace lemon {
namespace backends {

namespace {

#ifdef _WIN32
constexpr const char* kEngineExe = "qwenox-engine-win.exe";
constexpr const char* kApiExe = "qwenox-win.exe";
#else
constexpr const char* kEngineExe = "qwenox-engine";
constexpr const char* kApiExe = "qwenox-win";
#endif

std::string lower_ascii(std::string value) {
    std::transform(value.begin(), value.end(), value.begin(),
                   [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return value;
}

// Compares dotted numeric versions ("v0.0.9" >= "v0.0.8"), ignoring any
// non-numeric suffix such as "-fix-2".
int compare_version(const std::string& a, const std::string& b) {
    const auto parse = [](const std::string& text) {
        std::vector<long> parts;
        long current = 0;
        bool any = false;
        for (char c : text) {
            if (std::isdigit(static_cast<unsigned char>(c))) {
                current = current * 10 + (c - '0');
                any = true;
            } else if (c == '.') {
                parts.push_back(any ? current : 0);
                current = 0;
                any = false;
            } else if (any) {
                break;
            }
        }
        parts.push_back(any ? current : 0);
        return parts;
    };
    const std::vector<long> pa = parse(a);
    const std::vector<long> pb = parse(b);
    const size_t n = std::max(pa.size(), pb.size());
    for (size_t i = 0; i < n; ++i) {
        const long va = i < pa.size() ? pa[i] : 0;
        const long vb = i < pb.size() ? pb[i] : 0;
        if (va != vb) return va < vb ? -1 : 1;
    }
    return 0;
}

// Whitespace splitter that keeps quoted spans intact, so an argument like
// --chat-template-kwargs "{\"x\":1}" survives.
std::vector<std::string> split_args(const std::string& text) {
    std::vector<std::string> out;
    std::string current;
    bool in_quotes = false;
    char quote = 0;
    for (char c : text) {
        if (in_quotes) {
            if (c == quote) in_quotes = false;
            else current += c;
        } else if (c == '"' || c == '\'') {
            in_quotes = true;
            quote = c;
        } else if (std::isspace(static_cast<unsigned char>(c))) {
            if (!current.empty()) {
                out.push_back(current);
                current.clear();
            }
        } else {
            current += c;
        }
    }
    if (!current.empty()) out.push_back(current);
    return out;
}

std::string option_string(const RecipeOptions& options, const std::string& key) {
    if (options.has_option(key)) {
        const json value = options.get_option(key);
        if (value.is_string()) return value.get<std::string>();
        if (!value.is_null()) return value.dump();
    }
    if (auto* cfg = RuntimeConfig::global()) {
        return cfg->backend_string("halowin", key);
    }
    return "";
}

// The v0.0.5 engine only opens its line-protocol port once the weights are
// resident, so a TCP connect to the engine port is the readiness signal.
// (`/cache` on qwenox API proxies the engine CSTAT verb, which v0.0.5 no longer
// answers, so it cannot be used as the gate.)
bool engine_port_open(const std::string& host, int port, int timeout_ms) {
#ifdef _WIN32
    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) return false;
    bool ok = false;
    SOCKET s = ::socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    if (s != INVALID_SOCKET) {
        sockaddr_in addr{};
        addr.sin_family = AF_INET;
        addr.sin_port = htons(static_cast<u_short>(port));
        if (::inet_pton(AF_INET, host.c_str(), &addr.sin_addr) == 1) {
            u_long nonblock = 1;
            ::ioctlsocket(s, FIONBIO, &nonblock);
            if (::connect(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0) {
                ok = true;
            } else if (WSAGetLastError() == WSAEWOULDBLOCK) {
                fd_set wf;
                FD_ZERO(&wf);
                FD_SET(s, &wf);
                timeval tv{timeout_ms / 1000, (timeout_ms % 1000) * 1000};
                if (::select(0, nullptr, &wf, nullptr, &tv) > 0) {
                    int err = 0;
                    int len = sizeof(err);
                    ::getsockopt(s, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&err), &len);
                    ok = (err == 0);
                }
            }
        }
        ::closesocket(s);
    }
    WSACleanup();
    return ok;
#else
    int s = ::socket(AF_INET, SOCK_STREAM, 0);
    if (s < 0) return false;
    bool ok = false;
    sockaddr_in addr{};
    addr.sin_family = AF_INET;
    addr.sin_port = htons(static_cast<uint16_t>(port));
    if (::inet_pton(AF_INET, host.c_str(), &addr.sin_addr) == 1) {
        const int flags = ::fcntl(s, F_GETFL, 0);
        ::fcntl(s, F_SETFL, flags | O_NONBLOCK);
        if (::connect(s, reinterpret_cast<sockaddr*>(&addr), sizeof(addr)) == 0) {
            ok = true;
        } else if (errno == EINPROGRESS) {
            fd_set wf;
            FD_ZERO(&wf);
            FD_SET(s, &wf);
            timeval tv{timeout_ms / 1000, (timeout_ms % 1000) * 1000};
            if (::select(s + 1, nullptr, &wf, nullptr, &tv) > 0) {
                int err = 0;
                socklen_t len = sizeof(err);
                ::getsockopt(s, SOL_SOCKET, SO_ERROR, &err, &len);
                ok = (err == 0);
            }
        }
    }
    ::close(s);
    return ok;
#endif
}

// A `.hgn` bundle: one main weights file plus the optional overlay/MTP/vision
// sidecars and a tokenizer directory, all inside one model folder.
std::vector<ModelInfo> halowin_discover_models() {
    std::vector<ModelInfo> models;

    std::string root;
    if (auto* cfg = RuntimeConfig::global()) {
        root = cfg->backend_string("halowin", "halowin_models_dir");
    }
    if (root.empty()) {
        root = (fs::path(utils::get_hf_cache_dir()) / "halowin").string();
    }

    std::error_code ec;
    const fs::path root_path = utils::path_from_utf8(root);
    if (!fs::is_directory(root_path, ec)) {
        return models;
    }

    for (const auto& entry : fs::directory_iterator(root_path, ec)) {
        if (!entry.is_directory(ec)) continue;
        const fs::path dir = entry.path();

        std::string main;
        std::string overlay;
        std::string ngram;
        std::string mtp;
        std::string vision;
        for (const auto& file : fs::directory_iterator(dir, ec)) {
            if (!file.is_regular_file(ec)) continue;
            const fs::path path = file.path();
            if (lower_ascii(path.extension().string()) != ".hgn") continue;
            const std::string name = lower_ascii(path.filename().string());
            if (name.find("vision") != std::string::npos) {
                if (vision.empty()) vision = utils::path_to_utf8(path);
            } else if (name.find("mtp") != std::string::npos) {
                if (mtp.empty()) mtp = utils::path_to_utf8(path);
            } else if (name.find("ngram") != std::string::npos ||
                       name.find("n-gram") != std::string::npos) {
                // hgn v2 splits the PLE n-gram table into its own file; it is a
                // separate positional argument, not a second main checkpoint.
                if (ngram.empty()) ngram = utils::path_to_utf8(path);
            } else if (name.find("overlay") != std::string::npos) {
                if (overlay.empty()) overlay = utils::path_to_utf8(path);
            } else if (main.empty()) {
                main = utils::path_to_utf8(path);
            }
        }
        if (main.empty()) continue;

        const fs::path tokenizer = dir / "tokenizer";
        if (!fs::exists(tokenizer / "tokenizer.json", ec)) continue;

        ModelInfo info;
        info.model_name = dir.filename().string() + "-HaloWin";
        info.recipe = "halowin";
        info.source = "local_path";
        info.suggested = true;
        info.downloaded = true;
        info.type = ModelType::LLM;
        info.device = DEVICE_GPU;
        info.labels.push_back("chat");
        if (!vision.empty()) info.labels.push_back("vision");

        info.checkpoints["main"] = main;
        info.resolved_paths["main"] = main;
        if (!overlay.empty()) {
            info.checkpoints["overlay"] = overlay;
            info.resolved_paths["overlay"] = overlay;
        }
        if (!ngram.empty()) {
            info.checkpoints["ngram"] = ngram;
            info.resolved_paths["ngram"] = ngram;
        }
        if (!mtp.empty()) {
            info.checkpoints["mtp"] = mtp;
            info.resolved_paths["mtp"] = mtp;
        }
        if (!vision.empty()) {
            info.checkpoints["vision"] = vision;
            info.resolved_paths["vision"] = vision;
        }
        const std::string tokenizer_dir = utils::path_to_utf8(tokenizer);
        info.checkpoints["tokenizer"] = tokenizer_dir;
        info.resolved_paths["tokenizer"] = tokenizer_dir;

        std::uintmax_t total_bytes = 0;
        for (const auto& [type, path] : info.resolved_paths) {
            // The v2 n-gram table is a disk-resident PLE lookup the engine reads
            // on demand, not part of the resident working set, so it must not
            // count toward the "too large for RAM" check.
            if (type == "ngram") continue;
            std::error_code size_ec;
            const fs::path file = utils::path_from_utf8(path);
            if (fs::is_regular_file(file, size_ec)) {
                total_bytes += fs::file_size(file, size_ec);
            }
        }
        info.size = static_cast<double>(total_bytes) / 1e9;

        models.push_back(std::move(info));
    }

    return models;
}

}  // namespace

InstallParams HalowinServer::get_install_params(const std::string& /*backend*/,
                                                const std::string& version) {
    InstallParams params;
    // The upstream repo was renamed gfx1151-engine -> Qwenox; GitHub redirects
    // the old name, but the asset names did not change with the rename.
    params.repo = "IIIIIllllIIIIIlllll/Qwenox";
    // Upstream renamed the Windows asset twice:
    //   v0.0.1..v0.0.3  release-windows.zip
    //   v0.0.4..v0.0.7  releases-windows.zip
    //   v0.0.8          qwenox-v0.0.8-windows.zip
    //   v0.0.9+         qwenox-<version>-win64.zip (tag without the leading "v")
    // Parse the naming rules instead of pinning a single name so a version bump
    // only has to change the version passed in.
    if (compare_version(version, "v0.0.9") >= 0) {
        params.filename = "qwenox-" + version.substr(version.front() == 'v' ? 1 : 0) + "-win64.zip";
    } else if (compare_version(version, "v0.0.8") >= 0) {
        params.filename = "qwenox-" + version + "-windows.zip";
    } else if (compare_version(version, "v0.0.4") >= 0) {
        params.filename = "releases-windows.zip";
    } else {
        params.filename = "release-windows.zip";
    }
    return params;
}

HalowinServer::HalowinServer(const std::string& log_level, ModelManager* model_manager,
                             BackendManager* backend_manager)
    : WrappedServer("HaloWin", log_level, model_manager, backend_manager) {
}

HalowinServer::~HalowinServer() {
    unload();
}

std::string HalowinServer::resolve_engine_binary(bool engine) {
    const std::string exe = engine ? kEngineExe : kApiExe;

    if (auto* cfg = RuntimeConfig::global()) {
        const std::string bin_dir = cfg->backend_string("halowin", "halowin_bin_dir");
        if (!bin_dir.empty()) {
            std::error_code ec;
            const fs::path candidate = utils::path_from_utf8(bin_dir) / exe;
            if (fs::exists(candidate, ec)) return utils::path_to_utf8(candidate);
        }
    }

    // The standard "*_bin" hook resolves the front-end. The engine lives in the
    // same directory, so reuse that directory when the hook points at a path.
    const std::string external = BackendUtils::find_external_backend_binary("halowin", "win");
    if (!external.empty()) {
        std::error_code ec;
        if (!engine) return external;
        const fs::path candidate = utils::path_from_utf8(external).parent_path() / exe;
        if (fs::exists(candidate, ec)) return utils::path_to_utf8(candidate);
    }

    const std::string install_dir = BackendUtils::get_install_directory("halowin", "win");
    return find_executable_in_dir(install_dir, exe);
}

std::string HalowinServer::resolve_binary(bool engine) const {
    if (!bin_dir_override_.empty()) {
        std::error_code ec;
        const fs::path candidate =
            utils::path_from_utf8(bin_dir_override_) / (engine ? kEngineExe : kApiExe);
        if (fs::exists(candidate, ec)) return utils::path_to_utf8(candidate);
    }
    return resolve_engine_binary(engine);
}

bool HalowinServer::is_backend_alive() const {
    if (was_watchdog_triggered()) return false;

    const ProcessHandle api_handle = get_process_handle_snapshot();
    if (!has_process_handle(api_handle) || !utils::ProcessManager::is_running(api_handle)) {
        return false;
    }

    std::lock_guard<std::mutex> lock(engine_mutex_);
    return has_process_handle(engine_handle_) &&
           utils::ProcessManager::is_running(engine_handle_);
}

bool HalowinServer::wait_for_halowin_ready(long timeout_seconds) {
    // /health answers as soon as qwenox API is up. The v0.0.5 engine opens its
    // line-protocol port (engine_port_) only after the weights are resident, so
    // a TCP connect there is the "model loaded" signal; qwenox API /cache cannot
    // be used because it proxies the engine CSTAT verb, which v0.0.5 dropped.
    const std::string health_url = get_base_url() + "/health";
    const auto deadline = std::chrono::steady_clock::now() + std::chrono::seconds(timeout_seconds);

    std::cout << "Waiting for HaloWin engine to load (timeout: " << timeout_seconds << "s)..."
              << std::endl;

    bool api_up = false;
    while (std::chrono::steady_clock::now() < deadline) {
        if (load_cancel_ && load_cancel_->load()) {
            LOG(WARNING, "HaloWin") << "Load cancelled while waiting for readiness" << std::endl;
            return false;
        }

        const ProcessHandle api_handle = get_process_handle_snapshot();
        if (!has_process_handle(api_handle) || !utils::ProcessManager::is_running(api_handle)) {
            LOG(ERROR, "HaloWin") << "qwenox API exited during startup" << std::endl;
            return false;
        }
        {
            std::lock_guard<std::mutex> lock(engine_mutex_);
            if (!has_process_handle(engine_handle_) ||
                !utils::ProcessManager::is_running(engine_handle_)) {
                LOG(ERROR, "HaloWin") << "qwenox engine exited during startup" << std::endl;
                return false;
            }
        }

        if (!api_up) {
            api_up = utils::HttpClient::is_reachable(
                health_url, 1, utils::HttpSecurityPolicy::TrustedLoopback);
        }
        if (api_up && engine_port_open("127.0.0.1", engine_port_, 1000)) {
            LOG(INFO, "HaloWin") << "Engine is ready" << std::endl;
            start_backend_watchdog("/health");
            return true;
        }

        std::this_thread::sleep_for(std::chrono::seconds(1));
    }

    LOG(ERROR, "HaloWin") << "Engine did not become ready within " << timeout_seconds
                          << "s (large weights cold-load from disk)" << std::endl;
    return false;
}

void HalowinServer::load(const std::string& model_name,
                         const ModelInfo& model_info,
                         const RecipeOptions& options,
                         bool /*do_not_upgrade*/) {
    LOG(INFO, "HaloWin") << "Loading model: " << model_name << std::endl;

    int ctx_size = options.has_option("ctx_size") ? options.get_option("ctx_size").get<int>() : 0;
    if (ctx_size <= 0) {
        ctx_size = 32768;
        LOG(INFO, "HaloWin") << "No ctx_size given; defaulting to " << ctx_size << std::endl;
    }

    auto model_file = [&](const char* type) -> std::string {
        std::string path = model_info.resolved_path(type);
        if (path.empty()) path = model_info.checkpoint(type);
        std::error_code ec;
        if (!path.empty() && fs::exists(utils::path_from_utf8(path), ec)) return path;
        return "";
    };

    const std::string main_path = model_file("main");
    if (main_path.empty()) {
        throw std::runtime_error(
            "HaloWin model '" + model_name +
            "' is missing its main checkpoint (.hgn bundle or GGUF)");
    }
    // GGUF weights reuse llama.cpp's files: the first shard goes positionally,
    // MTP is a sidecar env var, and the optional vision tower is an mmproj.
    const bool is_gguf =
        lower_ascii(utils::path_from_utf8(main_path).extension().string()) == ".gguf";

    std::string tokenizer_dir = model_info.resolved_path("tokenizer");
    if (tokenizer_dir.empty()) tokenizer_dir = model_info.checkpoint("tokenizer");
    if (tokenizer_dir.empty()) {
        // GGUF entries usually carry no explicit tokenizer checkpoint; upstream
        // keeps tokenizer.json in a tokenizer/ folder beside the weights.
        std::error_code ec;
        fs::path dir = utils::path_from_utf8(main_path).parent_path();
        for (int depth = 0; depth < 3 && !dir.empty(); ++depth) {
            if (fs::exists(dir / "tokenizer" / "tokenizer.json", ec)) {
                tokenizer_dir = utils::path_to_utf8(dir / "tokenizer");
                break;
            }
            const fs::path parent = dir.parent_path();
            if (parent == dir) break;
            dir = parent;
        }
    }
    const bool have_tokenizer =
        !tokenizer_dir.empty() &&
        fs::exists(utils::path_from_utf8(tokenizer_dir) / "tokenizer.json");
    if (!have_tokenizer) {
        if (!is_gguf) {
            throw std::runtime_error(
                "HaloWin model '" + model_name +
                "' is missing tokenizer/tokenizer.json (resolved: '" + tokenizer_dir +
                "'); place tokenizer.json in <weights dir>/tokenizer/ or set a tokenizer checkpoint");
        }
        // GGUF weights embed tokenizer.ggml.* and the chat template; the API
        // reads them from the shard first and only falls back to --tokenizer.
        LOG(INFO, "HaloWin") << "No tokenizer.json for " << model_name
                             << "; using the tokenizer embedded in the GGUF" << std::endl;
        tokenizer_dir.clear();
    }

    const std::string overlay = model_file("overlay");
    const std::string ngram = model_file("ngram");
    // A llamacpp-recipe entry names the sidecars "draft"/"mmproj"; the halowin
    // recipe names them "mtp"/"vision". Accept either so one entry serves both.
    std::string mtp = model_file("mtp");
    if (mtp.empty()) mtp = model_file("draft");
    std::string vision = model_file("vision");
    if (vision.empty()) vision = model_file("mmproj");

    std::string api_path = resolve_binary(/*engine=*/false);
    std::string engine_path = resolve_binary(/*engine=*/true);
    if (api_path.empty() || engine_path.empty()) {
        try {
            backend_manager_->install_backend("halowin", "win");
        } catch (const std::exception& e) {
            LOG(WARNING, "HaloWin") << "Engine install failed: " << e.what() << std::endl;
        }
        if (api_path.empty()) api_path = resolve_binary(/*engine=*/false);
        if (engine_path.empty()) engine_path = resolve_binary(/*engine=*/true);
    }
    if (api_path.empty()) {
        throw std::runtime_error(
            "HaloWin qwenox API not found. Install the halowin engine or set halowin_bin_dir.");
    }
    if (engine_path.empty()) {
        throw std::runtime_error(
            "HaloWin qwenox engine not found. Install the halowin engine or set halowin_bin_dir.");
    }

    port_ = choose_port();
    engine_port_ = utils::ProcessManager::find_free_port(port_ + 1);
    if (engine_port_ <= 0 || engine_port_ == port_) {
        engine_port_ = utils::ProcessManager::find_free_port(port_ + 2);
    }
    if (engine_port_ <= 0) {
        throw std::runtime_error("Failed to find a free port for the HaloWin engine");
    }

    const std::string workdir =
        utils::path_to_utf8(utils::path_from_utf8(api_path).parent_path());

    std::vector<std::pair<std::string, std::string>> env = {
        {"QWENOX_QSA_WMMA", "1"}, {"QWENOX_QSA_WMMA_BTV", "1"},
        {"QWENOX_MOE_LT", "1"}, {"QWENOX_MOE_LT_BF16", "1"}, {"QWENOX_GR_BF16", "1"},
        {"QWENOX_GDN_STREAM", "1"}, {"QWENOX_GDN_WAVE", "1"}, {"QWENOX_NOWARMUP", "1"},
        {"QWENOX_GEMM_WMMA", "1"}, {"QWENOX_GDN_FUSED", "1"},
        {"QWENOX_INDEX_FUSED2", "1"}, {"QWENOX_PP_MOE_OUT", "1"},
        {"QWENOX_INDEX_STREAM_SELECT", "1"}, {"QWENOX_KVSNAP", "1"},
        {"QWENOX_KVSNAP_MAX_GB", "20"}, {"QWENOX_RCKPT_MAX", "8"},
        {"QWENOX_KV_PAGED", "1"},
    };
    // KV encoding: upstream service.conf ships q8 (INT8 keys/values with FP16
    // per-row scales, ~1/3 the bytes of bf16); the engine binary itself still
    // defaults to bf16 when QWENOX_KV_TYPE is unset, and we spawn the engine
    // directly, so pass it explicitly. bf16/fp16/fp32/q8 are accepted.
    const std::string kv_type = option_string(options, "halowin_kv_type");
    env.push_back({"QWENOX_KV_TYPE", kv_type.empty() ? "q8" : kv_type});

    // Page pool: the engine defaults to exactly one max-context sequence, so two
    // concurrent slots would fight over it. Give every slot a full window.
    const std::string pool_tokens = option_string(options, "halowin_kv_pool_tokens");
    if (!pool_tokens.empty()) {
        env.push_back({"QWENOX_KV_POOL_TOKENS", pool_tokens});
    } else {
        const std::string parallel_hint = option_string(options, "halowin_parallel");
        long long slots = 1;
        try {
            if (!parallel_hint.empty()) slots = std::stoll(parallel_hint);
        } catch (...) {
            slots = 1;
        }
        if (slots < 1) slots = 1;
        if (slots > 8) slots = 8;
        env.push_back({"QWENOX_KV_POOL_TOKENS", std::to_string(slots * ctx_size)});
    }
    // Prefill 4-bit MoE (W4A4 iu4): upstream ships MOE_A4=3 (gate/up + down) in
    // the release service.conf, but the engine is spawned directly here, so
    // nothing would turn it on. 3 is the upstream production default; 0 restores
    // the full-precision prefill path. Only affects hgn v2 4-bit weights.
    const std::string moe_a4 = option_string(options, "halowin_moe_a4");
    env.push_back({"QWENOX_MOE_A4", moe_a4.empty() ? "3" : moe_a4});

    // Prefill chunk: an empty option keeps the engine default (Windows 6144);
    // 4096 shrinks the prefill workspace by ~3.5 GiB at a small PP cost.
    const std::string prefill_chunk = option_string(options, "halowin_prefill_chunk");
    if (!prefill_chunk.empty()) {
        env.push_back({"QWENOX_PREFILL_CHUNK", prefill_chunk});
    }
    // MTP draft length: empty keeps the upstream default (auto: greedy 4,
    // sampling adapts 3-7). Setting 1-8 forces a fixed gamma for every request.
    const std::string mtp_gamma = option_string(options, "halowin_mtp_gamma");
    if (!mtp_gamma.empty()) {
        env.push_back({"QWENOX_SPEC_GAMMA", mtp_gamma});
    }
    // Concurrent serve slots: default 1; 2-8 share the paged KV pool (each extra
    // slot costs ~0.12 GiB). KV paging is always enabled above, as required.
    const std::string parallel = option_string(options, "halowin_parallel");
    env.push_back({"QWENOX_PARALLEL", parallel.empty() ? "1" : parallel});

    if (is_gguf) {
        // Pure-GGUF weights (upstream G3.3) — the same shards llama.cpp uses. An
        // explicit (possibly empty) MTP value disables the engine's own
        // mtp-*.gguf auto-discovery so a stray sidecar cannot change the drafter.
        env.push_back({"QWENOX_GGUF", main_path});
        env.push_back({"QWENOX_GGUF_DENSE", "1"});
        env.push_back({"QWENOX_GGUF_MTP", mtp});
    }

    // hgn bundles pass every component positionally (start_hgn.sh order); GGUF
    // takes only the first shard here, with MTP supplied through the env above.
    std::vector<std::string> engine_args;
    engine_args.push_back(main_path);
    if (!is_gguf) {
        if (!overlay.empty()) engine_args.push_back(overlay);
        if (!ngram.empty() && ngram != main_path) engine_args.push_back(ngram);
        if (!mtp.empty()) engine_args.push_back(mtp);
    }
    engine_args.push_back("--serve");
    engine_args.push_back("--host");
    engine_args.push_back("127.0.0.1");
    engine_args.push_back("--port");
    engine_args.push_back(std::to_string(engine_port_));
    engine_args.push_back("--maxctx");
    engine_args.push_back(std::to_string(ctx_size));
    if (!vision.empty()) {
        engine_args.push_back("--vision-tower");
        engine_args.push_back(vision);
    }
    for (const auto& arg : split_args(option_string(options, "halowin_engine_args"))) {
        engine_args.push_back(arg);
    }

    // Always capture child output through a pipe. The engine is a
    // console-subsystem exe (pipe + CREATE_NO_WINDOW keeps it windowless), and
    // the v0.0.7 qwenox API is a GUI app: it only calls console_open() when its
    // stdout is neither a pipe nor a file, and it only enters tray/single-
    // instance mode without --console. Piping keeps it headless.
    const bool inherit_child_output = true;

    LOG(INFO, "HaloWin") << "Starting qwenox-engine: " << engine_path << std::endl;
    {
        std::lock_guard<std::mutex> lock(engine_mutex_);
        engine_handle_ = utils::ProcessManager::start_process(
            engine_path, engine_args, workdir, inherit_child_output, true, env);
        if (!has_process_handle(engine_handle_) ||
            !utils::ProcessManager::is_running(engine_handle_)) {
            engine_handle_ = {nullptr, 0};
            throw std::runtime_error("Failed to start the HaloWin qwenox engine");
        }
    }

    std::vector<std::string> api_args = {
        "--engine", "127.0.0.1:" + std::to_string(engine_port_),
        "--host", "127.0.0.1",
        "--port", std::to_string(port_),
        "--context", std::to_string(ctx_size),
        // GUI build: --console keeps it out of tray/single-instance mode; with a
        // piped stdout it does not allocate a console window either.
        "--console",
    };
    // GGUF weights embed tokenizer.ggml.* in the first shard; the API accepts a
    // .gguf path for --tokenizer and reads the vocab from its metadata.
    const std::string tokenizer_arg =
        !tokenizer_dir.empty() ? tokenizer_dir : (is_gguf ? main_path : std::string());
    if (!tokenizer_arg.empty()) {
        api_args.push_back("--tokenizer");
        api_args.push_back(tokenizer_arg);
    }
    // Thinking effort and preserve_thinking are API-side request fields, so
    // they cannot ride on the engine command line. Point the front-end at an
    // overrides file with mode "default": requests that omit a field use these
    // defaults, while any client that sends its own still wins.
    const std::string effort = lower_ascii(option_string(options, "halowin_reasoning_effort"));
    std::string effort_value;
    if (!effort.empty()) {
        effort_value = effort;
        if (effort_value == "high" || effort_value == "max" || effort_value == "ultra" ||
            effort_value == "ultracode" || effort_value == "extreme") {
            effort_value = "xhigh";
        } else if (effort_value == "minimal") {
            effort_value = "low";
        }
        if (effort_value != "off" && effort_value != "low" && effort_value != "medium" &&
            effort_value != "xhigh") {
            throw std::runtime_error("halowin_reasoning_effort must be off, low, medium or xhigh");
        }
    }
    const fs::path overrides =
        utils::path_from_utf8(workdir) / "data" / "api-overrides.lmes.json";
    std::error_code ec;
    fs::create_directories(overrides.parent_path(), ec);
    std::ofstream f(overrides, std::ios::binary | std::ios::trunc);
    f << "{\n  \"preserve_thinking\": {\"mode\": \"default\", \"value\": true}";
    if (!effort_value.empty()) {
        f << ",\n  \"reasoning_effort\": {\"mode\": \"default\", \"value\": \"" << effort_value
          << "\"}";
    }
    f << "\n}\n";
    f.close();
    if (!f) {
        throw std::runtime_error("cannot write qwenox overrides file: " +
                                 utils::path_to_utf8(overrides));
    }
    api_args.push_back("--overrides");
    api_args.push_back(utils::path_to_utf8(overrides));
    LOG(INFO, "HaloWin") << "Default preserve_thinking: true"
                         << (effort_value.empty() ? "" : ", reasoning_effort: " + effort_value)
                         << std::endl;
    for (const auto& arg : split_args(option_string(options, "halowin_args"))) {
        api_args.push_back(arg);
    }

    LOG(INFO, "HaloWin") << "Starting qwenox API: " << api_path << std::endl;
    const ProcessHandle api_handle = utils::ProcessManager::start_process(
        api_path, api_args, workdir, inherit_child_output, true, env);
    set_process_handle(api_handle, api_path, api_args);
    if (!has_process_handle(api_handle) || !utils::ProcessManager::is_running(api_handle)) {
        const ProcessHandle dead = consume_process_handle_for_cleanup();
        if (has_process_handle(dead)) utils::ProcessManager::stop_process(dead);
        stop_engine();
        throw std::runtime_error("Failed to start the HaloWin qwenox API front-end");
    }

    if (!wait_for_halowin_ready(1800)) {
        unload();
        throw std::runtime_error("HaloWin engine failed to become ready");
    }

    is_loaded_ = true;
    LOG(INFO, "HaloWin") << "Model loaded; OpenAI front-end on port " << port_ << std::endl;
}

void HalowinServer::stop_engine() {
    std::lock_guard<std::mutex> lock(engine_mutex_);
    if (has_process_handle(engine_handle_)) {
        utils::ProcessManager::stop_process(engine_handle_);
        engine_handle_ = {nullptr, 0};
    }
    engine_port_ = 0;
}

void HalowinServer::unload() {
    stop_backend_watchdog();
    LOG(INFO, "HaloWin") << "Unloading model..." << std::endl;

    // Stop the front-end first so nothing new reaches the engine as it goes down.
    const ProcessHandle api_handle = consume_process_handle_for_cleanup();
    if (has_process_handle(api_handle)) {
        utils::ProcessManager::stop_process(api_handle);
    }

    stop_engine();
    is_loaded_ = false;
}

json HalowinServer::chat_completion(const json& request) {
    if (!is_loaded_) {
        throw ModelNotLoadedException(server_name_);
    }
    return forward_request("/v1/chat/completions", request);
}

json HalowinServer::completion(const json& request) {
    if (!is_loaded_) {
        throw ModelNotLoadedException(server_name_);
    }
    return forward_request("/v1/completions", request);
}

json HalowinServer::responses(const json& request) {
    if (!is_loaded_) {
        throw ModelNotLoadedException(server_name_);
    }
    return forward_request("/v1/responses", request);
}

namespace halowin {

std::unique_ptr<WrappedServer> create(const BackendContext& ctx) {
    return make_server<HalowinServer>(ctx);
}

namespace {

// HaloWin model-management behavior: models come from scanning the local
// models directory for .hgn bundles, so discovery is the whole policy.
class HalowinOps : public BackendOps {
public:
    std::vector<ModelInfo> discover_models(const BackendOpsContext&) const override {
        return halowin_discover_models();
    }

    bool is_downloaded(const ModelInfo& info, const BackendOpsContext&) const override {
        std::string main = info.resolved_path("main");
        if (main.empty()) main = info.checkpoint("main");
        std::error_code ec;
        return !main.empty() && fs::exists(utils::path_from_utf8(main), ec);
    }
};

}  // namespace

const BackendSpec* spec() { return make_spec<HalowinServer>(descriptor); }
const BackendOps* ops() { return single_ops<HalowinOps>(); }

}  // namespace halowin

}  // namespace backends
}  // namespace lemon
