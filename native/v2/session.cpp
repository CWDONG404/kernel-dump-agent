#include "session.h"
#include "engine.h"

#include <algorithm>
#include <chrono>
#include <condition_variable>
#include <iostream>
#include <thread>

namespace kda::v2 {
namespace {

constexpr std::size_t kMaxRequest = 64 * 1024;
constexpr std::size_t kMaxCallbackUnits = 256 * 1024;

// 仅在引擎已核验目标为 x64 内核转储时使用这些字段。
struct DumpPrefix {
    char signature[8];
    ULONG major, build;
    ULONG64 directory, pfn, loadedModules, processHead;
    ULONG machine, processors;
};
static_assert(offsetof(DumpPrefix, processHead) == 0x28 && sizeof(DumpPrefix) == 0x38);

class Deadline {
    std::mutex mutex_;
    std::condition_variable cv_;
    bool done_ = false;
    std::thread thread_;
public:
    explicit Deadline(int seconds) : thread_([this, seconds] {
        std::unique_lock lock(mutex_);
        if (!cv_.wait_for(lock, std::chrono::seconds(seconds), [this] { return done_; })) {
            // 无法保证所有 DbgEng 调用都能响应中断。超时后绝不复用失同步的上下文。
            TerminateProcess(GetCurrentProcess(), ERROR_TIMEOUT);
        }
    }) {}
    ~Deadline() {
        {
            std::lock_guard lock(mutex_);
            done_ = true;
        }
        cv_.notify_one();
        thread_.join();
    }
};

bool LocalDrive(const std::wstring& path) {
    if (path.size() < 3 || !((path[0] >= L'A' && path[0] <= L'Z') ||
        (path[0] >= L'a' && path[0] <= L'z')) || path[1] != L':' || path[2] != L'\\') return false;
    const auto drive = path.substr(0, 3);
    // 查询 DOS 设备映射，不先向映射盘发出目录/文件请求。仅接受普通硬盘卷，
    // 包括挂载为本机卷的 VHD。SUBST、网络重定向器和无法核实的设备均拒绝。
    wchar_t device[1024]{};
    if (!QueryDosDeviceW(drive.substr(0, 2).c_str(), device, static_cast<DWORD>(std::size(device)))) return false;
    constexpr std::wstring_view prefix = L"\\Device\\HarddiskVolume";
    const std::wstring_view target(device);
    if (!target.starts_with(prefix) || target.size() == prefix.size() ||
        target.find_first_not_of(L"0123456789", prefix.size()) != target.npos) return false;
    wchar_t volume[64]{};
    return GetVolumeNameForVolumeMountPointW(drive.c_str(), volume, static_cast<DWORD>(std::size(volume))) &&
           std::wstring_view(volume).starts_with(L"\\\\?\\Volume{") && GetDriveTypeW(drive.c_str()) == DRIVE_FIXED;
}

void PrepareHost() {
    if (!SetDefaultDllDirectories(LOAD_LIBRARY_SEARCH_APPLICATION_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32))
        throw std::runtime_error("无法限定本地运行库搜索目录。");
    // 仅清除此子进程继承的调试器配置，不改注册表或用户设置。
    for (const auto* key : { L"_NT_SYMBOL_PATH", L"_NT_ALT_SYMBOL_PATH", L"_NT_EXECUTABLE_IMAGE_PATH",
          L"_NT_SOURCE_PATH", L"_NT_DEBUGGER_EXTENSION_PATH", L"DBGHELP_HOMEDIR", L"DBGHELP_LOG",
          L"DBGHELP_DBGOUT", L"_NT_DEBUG_LOG_FILE_OPEN", L"_NT_DEBUG_LOG_FILE_APPEND",
          L"_NT_DEBUG_OPTIONS", L"DBGENG_NO_DEBUG_HEAP", L"_NT_DEBUGGER_COMMAND_LINE" })
        SetEnvironmentVariableW(key, nullptr);
    SymSetExtendedOption(SYMOPT_EX_DISALLOW_NETWORK_PATHS, TRUE);
}

std::wstring EmptySearchPath() {
    wchar_t exe[32768]{};
    const auto length = GetModuleFileNameW(nullptr, exe, static_cast<DWORD>(std::size(exe)));
    if (!length || length >= std::size(exe)) throw std::runtime_error("无法取得工作进程路径。");
    // 空字符串可能让调试器回退到默认路径。显式使用一个不存在的本机目录。
    auto dir = fs::path(exe).parent_path();
    auto path = dir / L"__kda_disabled_symbols__";
    if (!LocalPath(dir, true) || GetFileAttributesW(path.c_str()) != INVALID_FILE_ATTRIBUTES ||
        !SetCurrentDirectoryW(dir.c_str()))
        throw std::runtime_error("无法隔离默认符号搜索路径。");
    return path.wstring();
}

bool CheckLocalPath(const fs::path& path, bool directory, bool allowMissing) {
    const std::wstring& s = path.native();
    if (s.size() > 4096 || s.find_first_of(L"/*?\"<>|;") != s.npos ||
        s.find(L':', 2) != s.npos || !LocalDrive(s)) return false;
    // 逐级先查父目录，避免解析到联接点、重解析文件或云占位符。
    fs::path part = path.root_path();
    bool missing = false;
    bool isDirectory = true;
    for (const auto& entry : path.relative_path()) {
        const auto& segment = entry.native();
        if (!isDirectory || segment.empty() || segment.back() == L'.' || segment.back() == L' ') return false;
        auto stem = segment.substr(0, segment.find(L'.'));
        while (!stem.empty() && stem.back() == L' ') stem.pop_back();
        if (!_wcsicmp(stem.c_str(), L"CON") || !_wcsicmp(stem.c_str(), L"NUL") ||
            !_wcsicmp(stem.c_str(), L"PRN") || !_wcsicmp(stem.c_str(), L"AUX") ||
            !_wcsicmp(stem.c_str(), L"CONIN$") || !_wcsicmp(stem.c_str(), L"CONOUT$") ||
            (stem.size() == 4 && std::wstring_view(L"0123456789¹²³").find(stem[3]) != std::wstring_view::npos &&
             (!_wcsnicmp(stem.c_str(), L"COM", 3) || !_wcsnicmp(stem.c_str(), L"LPT", 3)))) return false;
        if (missing) continue;
        part /= entry;
        const DWORD attr = GetFileAttributesW(part.c_str());
        if (attr == INVALID_FILE_ATTRIBUTES) {
            const auto reason = GetLastError();
            if (!allowMissing || (reason != ERROR_FILE_NOT_FOUND && reason != ERROR_PATH_NOT_FOUND)) return false;
            missing = true;
            continue;
        }
        if (attr & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE | FILE_ATTRIBUTE_OFFLINE |
                    FILE_ATTRIBUTE_RECALL_ON_OPEN | FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS)) return false;
        isDirectory = (attr & FILE_ATTRIBUTE_DIRECTORY) != 0;
    }
    return missing || isDirectory == directory;
}

} // namespace

bool LocalPath(const fs::path& path, bool directory) {
    return CheckLocalPath(path, directory, false);
}

int VerifyLocal() {
    // 与调查通道分开。仅通过 stdin 接收路径，不在进程列表、日志或回复中回显。
    // 可新建模式只核实已有祖先和名称，绝不代表已创建或获准覆盖文件。
    std::string line;
    for (char ch; std::cin.get(ch);) {
        if (ch != '\n') {
            if (line.size() >= kMaxRequest) return 4;
            line.push_back(ch);
            continue;
        }
        bool accepted = false;
        try {
            const auto fields = ParseRequest(line);
            const auto kind = Require(fields, "kind");
            const auto path = Utf8ToWide(Require(fields, "path"));
            if (fields.size() == 2 && (kind == "file" || kind == "directory" ||
                                       kind == "file-or-new" || kind == "directory-or-new")) {
                accepted = CheckLocalPath(path, kind == "directory" || kind == "directory-or-new",
                                          kind == "file-or-new" || kind == "directory-or-new");
            }
        } catch (...) {
            // 单条不合格或格式错误仅拒绝本条检查。
        }
        std::cout << (accepted ? "1\n" : "0\n") << std::flush;
        line.clear();
    }
    return line.empty() ? 0 : 4;
}

HRESULT Capture::QueryInterface(REFIID iid, void** out) {
    if (!out) return E_POINTER;
    *out = nullptr;
    if (!IsEqualIID(iid, IID_IUnknown) && !IsEqualIID(iid, IID_IDebugOutputCallbacksWide)) return E_NOINTERFACE;
    *out = static_cast<IDebugOutputCallbacksWide*>(this);
    AddRef();
    return S_OK;
}

ULONG Capture::Release() {
    const ULONG n = InterlockedDecrement(&references_);
    if (!n) delete this;
    return n;
}

HRESULT Capture::Output(ULONG, PCWSTR text) {
    if (!text) return S_OK;
    try {
        std::lock_guard lock(mutex_);
        const auto length = std::wcslen(text);
        received_ += length;
        buffer_.append(text, std::min(length, kMaxCallbackUnits - buffer_.size()));
        return S_OK;
    } catch (...) {
        return E_OUTOFMEMORY;
    }
}

void Capture::Finish(Result& result) {
    std::lock_guard lock(mutex_);
    if (!buffer_.empty() && buffer_.back() >= 0xd800 && buffer_.back() <= 0xdbff) buffer_.pop_back();
    if (received_ > buffer_.size()) {
        result.Partial("调试输出已截断，收到 " + std::to_string(received_) + " 个 UTF-16 代码单元，保留 " +
                       std::to_string(buffer_.size()) + " 个。");
    }
    const auto text = WideToUtf8(buffer_);
    if (text.empty() && !buffer_.empty()) result.Partial("调试输出含无效 UTF-16，未纳入原文。");
    if (!result.output.empty() && !text.empty()) result.output += "\n";
    result.output += text;
    received_ = 0;
    buffer_.clear();
}

void Session::SetPaths(const std::wstring& symbols, const std::wstring& images) {
    const auto actual = symbols.empty() ? disabledPath_ : symbols;
    const auto image = images.empty() ? disabledPath_ : images;
    Check(symbols_->SetImagePathWide(image.c_str()), "SetImagePathWide");
    Check(symbols_->SetSymbolPathWide(actual.c_str()), "SetSymbolPathWide");
    std::vector<wchar_t> stage(32768);
    Check(symbols_->GetSymbolPathWide(stage.data(), static_cast<ULONG>(stage.size()), nullptr), "GetSymbolPathWide");
    if (_wcsicmp(stage.data(), actual.c_str()) != 0)
        throw std::runtime_error("引擎的符号搜索路径与本地授权范围不符。");
    Check(symbols_->GetImagePathWide(stage.data(), static_cast<ULONG>(stage.size()), nullptr), "GetImagePathWide");
    if (_wcsicmp(stage.data(), image.c_str()) != 0)
        throw std::runtime_error("引擎的映像搜索路径与本地授权范围不符。");
}

void Session::Configure(const std::string& path) {
    std::vector<fs::path> dirs;
    std::wstring joined;
    if (path.size() > 16384) throw std::runtime_error("符号搜索路径过长。");
    if (!path.empty()) {
        std::size_t i = 0;
        while (i <= path.size()) {
            const auto end = path.find(';', i);
            auto dir = Utf8ToWide(path.substr(i, end - i));
            while (dir.size() > 3 && dir.back() == L'\\') dir.pop_back();
            if (dirs.size() >= 32 || dir.size() <= 3 || !LocalPath(dir, true))
                throw std::runtime_error("符号目录必须是已存在的本机固定磁盘目录，不能使用磁盘根、服务、映射盘或链接。");
            if (std::none_of(dirs.begin(), dirs.end(), [&](const auto& d) { return !_wcsicmp(d.c_str(), dir.c_str()); })) {
                dirs.emplace_back(dir);
                if (!joined.empty()) joined += L";";
                joined += dir;
            }
            if (end == std::string::npos) break;
            i = end + 1;
        }
    }
    try {
        if (symbols_) SetPaths(joined, {});
    } catch (...) {
        dirty_ = true;
        throw;
    }
    roots_ = std::move(dirs);
    configuredPath_ = std::move(joined);
}

void Session::Open(const Fields& fields, Result& result) {
    Validate(fields, {"dumpPath", "symbolPath"});
    if (opened_) throw std::runtime_error("当前进程已打开样本，请关闭后新建工作进程。");
    if (!fields.contains("symbolPath")) throw std::runtime_error("必须显式指定 symbolPath，离线无目录时传空字符串。");
    auto path = Utf8ToWide(Require(fields, "dumpPath"));
    if (!LocalPath(path, false)) throw std::runtime_error("仅允许读取本机固定磁盘上的普通转储文件。");
    Configure(fields.at("symbolPath"));
    PrepareHost();
    disabledPath_ = EmptySearchPath();
    if (!SetEnvironmentVariableW(L"_NT_DEBUGGER_EXTENSION_PATH", disabledPath_.c_str()) ||
        !SetEnvironmentVariableW(L"PATH", disabledPath_.c_str()))
        throw std::runtime_error("无法限制调试器扩展的搜索范围。");

    // 持有只读共享句柄，直到调试器完成关闭。拒绝归档、重解析点和并发写入。
    dump_ = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                        FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    if (dump_ == INVALID_HANDLE_VALUE) throw std::runtime_error("无法只读打开该转储，检查文件权限和占用情况。");
    DumpPrefix header{};
    DWORD bytes{};
    BY_HANDLE_FILE_INFORMATION fileInfo{};
    if (!GetFileInformationByHandle(dump_, &fileInfo) || (fileInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) ||
        !ReadFile(dump_, &header, sizeof(header), &bytes, nullptr) || bytes != sizeof(header) ||
        memcmp(header.signature, "PAGEDU64", 8) != 0 || header.machine != IMAGE_FILE_MACHINE_AMD64) {
        throw std::runtime_error("仅支持 PAGEDU64 格式的 Windows x64 内核转储。");
    }
    headerProcessHead_ = header.processHead;

    Check(DebugCreate(IID_IDebugClient7, reinterpret_cast<void**>(client_.GetAddressOf())), "DebugCreate");
    Check(client_.As(&control_), "IDebugControl7");
    Check(client_.As(&symbols_), "IDebugSymbols5");
    Check(client_.As(&memory_), "IDebugDataSpaces");
    Check(client_.As(&system_), "IDebugSystemObjects4");
    Check(client_.As(&advanced_), "IDebugAdvanced3");
    Check(client_.As(&registers_), "IDebugRegisters2");
    output_.Attach(new Capture());
    Check(client_->SetOutputCallbacksWide(output_.Get()), "SetOutputCallbacksWide");

    constexpr ULONG safeEngine = DEBUG_ENGOPT_DISABLE_EXECUTION_COMMANDS | DEBUG_ENGOPT_DISALLOW_SHELL_COMMANDS |
        DEBUG_ENGOPT_DISABLE_MANAGED_SUPPORT | DEBUG_ENGOPT_DISABLESQM | DEBUG_ENGOPT_DISALLOW_NETWORK_PATHS |
        DEBUG_ENGOPT_DISALLOW_IMAGE_FILE_MAPPING | DEBUG_ENGOPT_DEBUGGING_SENSITIVE_DATA;
    ULONG engine{};
    Check(control_->GetEngineOptions(&engine), "GetEngineOptions");
    Check(control_->SetEngineOptions((engine & ~DEBUG_ENGOPT_ALLOW_NETWORK_PATHS) | safeEngine), "SetEngineOptions");
    Check(control_->GetEngineOptions(&engine), "GetEngineOptions");
    if ((engine & safeEngine) != safeEngine || (engine & DEBUG_ENGOPT_ALLOW_NETWORK_PATHS))
        throw std::runtime_error("调试器未确认离线设置，拒绝打开样本。");
    // 与使用者的 WinDbg 共享任何环境配置都可能触发隐式下载。只接受显式目录，禁用自动发现。
    constexpr ULONG safeSymbols = SYMOPT_CASE_INSENSITIVE | SYMOPT_UNDNAME | SYMOPT_DEFERRED_LOADS |
        SYMOPT_NO_UNQUALIFIED_LOADS | SYMOPT_FAIL_CRITICAL_ERRORS | SYMOPT_IGNORE_NT_SYMPATH |
        SYMOPT_NO_PROMPTS | SYMOPT_IGNORE_IMAGEDIR | SYMOPT_DISABLE_SYMSRV_AUTODETECT |
        SYMOPT_READONLY_CACHE | SYMOPT_DISABLE_SRVSTAR_ON_STARTUP | SYMOPT_SECURE;
    Check(symbols_->SetSymbolOptions(safeSymbols), "SetSymbolOptions");
    ULONG enabled{};
    Check(symbols_->GetSymbolOptions(&enabled), "GetSymbolOptions");
    if ((enabled & safeSymbols) != safeSymbols || (enabled & (SYMOPT_LOAD_ANYTHING | SYMOPT_ALLOW_ABSOLUTE_SYMBOLS)))
        throw std::runtime_error("调试器未确认符号加载限制。");
    SymSetExtendedOption(SYMOPT_EX_DISALLOW_NETWORK_PATHS, TRUE);
    if (!SymGetExtendedOption(SYMOPT_EX_DISALLOW_NETWORK_PATHS))
        throw std::runtime_error("DbgHelp 未确认禁止网络搜索。");
    Check(symbols_->SetSourcePathWide(disabledPath_.c_str()), "SetSourcePathWide");
    SetPaths(configuredPath_, {});

    Check(client_->OpenDumpFileWide(path.c_str(), 0), "OpenDumpFileWide");
    Check(control_->WaitForEvent(DEBUG_WAIT_DEFAULT, INFINITE), "WaitForEvent");
    ULONG cls{}, qualifier{}, processor{};
    Check(control_->GetDebuggeeType(&cls, &qualifier), "GetDebuggeeType");
    Check(control_->GetActualProcessorType(&processor), "GetActualProcessorType");
    if (cls != DEBUG_CLASS_KERNEL || (qualifier != DEBUG_KERNEL_SMALL_DUMP && qualifier != DEBUG_KERNEL_DUMP &&
        qualifier != DEBUG_KERNEL_FULL_DUMP && qualifier != DEBUG_KERNEL_ACTIVE_DUMP) ||
        processor != IMAGE_FILE_MACHINE_AMD64 || control_->IsPointer64Bit() != S_OK)
        throw std::runtime_error("该样本不属于受支持的 Windows x64 内核转储。");
    Check(control_->ReadBugCheckData(&code_, &args_[0], &args_[1], &args_[2], &args_[3]), "ReadBugCheckData");
    if (!code_) throw std::runtime_error("未取得有效停止码，可能是运行中系统的快照。");
    ULONG processors{};
    if (control_->GetNumberProcessors(&processors) != S_OK) result.Partial("处理器数量不可用。");
    BuildInventory(result);
    std::vector<std::string> args;
    for (auto value : args_) args.push_back(Quote(Hex(value)));
    result.data.Text("architecture", "x64");
    result.data.Text("dumpClass", DumpClassName(qualifier));
    result.data.Number("code", code_);
    result.data.Raw("args", Array(args));
    result.data.Number("build", header.build);
    result.data.Number("processors", processors);
    result.data.Number("loaded", loaded_);
    result.data.Number("unloaded", unloaded_);
    result.data.Text("symbolPath", WideToUtf8(configuredPath_));
    opened_ = true;
}

void Session::Close() {
    if (client_) {
        client_->EndSession(DEBUG_END_PASSIVE);
        client_->SetOutputCallbacksWide(nullptr);
    }
    registers_.Reset();
    advanced_.Reset();
    system_.Reset();
    memory_.Reset();
    symbols_.Reset();
    control_.Reset();
    client_.Reset();
    if (dump_ != INVALID_HANDLE_VALUE) {
        CloseHandle(dump_);
        dump_ = INVALID_HANDLE_VALUE;
    }
    opened_ = false;
}

void Session::Dispatch(const std::string& op, const Fields& fields, Result& result) {
    if (op == "close") {
        Validate(fields);
        dirty_ = true;
        Close();
        result.data.Flag("closed", true);
        return;
    }
    if (op == "open") {
        try { Open(fields, result); }
        catch (...) {
            if (!opened_) {
                dirty_ = true;
                Close();
            }
            throw;
        }
        return;
    }
    if (!opened_) throw std::runtime_error("请先使用 open 打开转储。");
    if (op == "modules") Modules(fields, result);
    else if (op == "reload") Reload(fields, result);
    else if (op == "lookup") Lookup(fields, result);
    else if (op == "stack") Stack(fields, result);
    else if (op == "threads") Threads(fields, result);
    else if (op == "fault" || op == "power") {
        Validate(fields, {"detail"});
        const bool detailed = fields.contains("detail");
        if (detailed && Get(fields, "detail") != "operation")
            throw std::runtime_error("仅支持从已核验的现场追加操作信息。");
        if (op == "fault") Fault(result, detailed);
        else Power(result, detailed);
    }
    else throw std::runtime_error("未知操作。仅接受协议中列出的只读调查动作。");
}

int Serve() {
    Session session;
    // 定长输入上限，避免无换行错误请求在进程内无限增长。
    std::array<char, kMaxRequest + 2> line{};
    while (!session.Finished()) {
        if (!std::cin.getline(line.data(), line.size())) {
            if (std::cin.eof() && std::cin.gcount() == 0) break;
            Result bad;
            bad.ok = false;
            bad.reason = "请求超过 64 KiB 或输入中断。";
            std::cout << bad.Serialize("", "", 0) << '\n' << std::flush;
            return 3;
        }
        auto start = std::chrono::steady_clock::now();
        Result result;
        std::string id, op;
        try {
            auto n = static_cast<std::size_t>(std::cin.gcount());
            if (!std::cin.eof() && n) --n;
            if (n > kMaxRequest) throw std::runtime_error("请求超过 64 KiB。");
            const auto fields = ParseRequest(std::string(line.data(), n));
            id = Require(fields, "id");
            op = Require(fields, "op");
            if (id.size() > 128 || op.size() > 32) throw std::runtime_error("请求标识或操作名过长。");
            Deadline deadline(op == "open" ? 180 : 90);
            session.Dispatch(op, fields, result);
        } catch (const std::exception& error) {
            result.ok = false;
            result.reason = error.what();
        } catch (...) {
            result.ok = false;
            result.reason = "引擎发生未识别错误。";
        }
        session.FinishOutput(result);
        const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - start);
        std::cout << result.Serialize(id, op, ms.count()) << '\n' << std::flush;
        if (!std::cout) break;
    }
    return 0;
}

} // namespace kda::v2
