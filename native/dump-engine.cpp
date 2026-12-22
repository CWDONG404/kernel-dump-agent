#include <windows.h>
#include <dbgeng.h>

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cwchar>
#include <filesystem>
#include <iomanip>
#include <iostream>
#include <iterator>
#include <mutex>
#include <regex>
#include <sstream>
#include <stdexcept>
#include <string>
#include <system_error>
#include <thread>
#include <vector>

namespace {

constexpr std::size_t kMaximumCapturedOutput = 2U * 1024U * 1024U;
std::mutex g_emitMutex;
HANDLE g_job = nullptr;

std::string JsonEscape(const std::string& value) {
    std::ostringstream escaped;
    for (const unsigned char ch : value) {
        switch (ch) {
            case '"': escaped << "\\\""; break;
            case '\\': escaped << "\\\\"; break;
            case '\b': escaped << "\\b"; break;
            case '\f': escaped << "\\f"; break;
            case '\n': escaped << "\\n"; break;
            case '\r': escaped << "\\r"; break;
            case '\t': escaped << "\\t"; break;
            default:
                if (ch < 0x20) {
                    escaped << "\\u" << std::hex << std::setw(4) << std::setfill('0') << static_cast<int>(ch)
                            << std::dec << std::setfill(' ');
                } else {
                    escaped << static_cast<char>(ch);
                }
        }
    }
    return escaped.str();
}

void Emit(const std::string& type,
          const std::string& phase = {},
          const std::string& message = {},
          const std::string& command = {},
          const std::string& category = {},
          const std::string& output = {},
          const std::string& dumpClass = {},
          const std::string& architecture = {}) {
    std::lock_guard lock(g_emitMutex);
    std::cout << "{\"type\":\"" << JsonEscape(type) << "\"";
    if (!phase.empty()) std::cout << ",\"phase\":\"" << JsonEscape(phase) << "\"";
    if (!message.empty()) std::cout << ",\"message\":\"" << JsonEscape(message) << "\"";
    if (!command.empty()) std::cout << ",\"command\":\"" << JsonEscape(command) << "\"";
    if (!category.empty()) std::cout << ",\"category\":\"" << JsonEscape(category) << "\"";
    if (!output.empty()) std::cout << ",\"output\":\"" << JsonEscape(output) << "\"";
    if (!dumpClass.empty()) std::cout << ",\"dumpClass\":\"" << JsonEscape(dumpClass) << "\"";
    if (!architecture.empty()) std::cout << ",\"architecture\":\"" << JsonEscape(architecture) << "\"";
    std::cout << "}\n" << std::flush;
}

std::string WideToUtf8(const std::wstring& value) {
    if (value.empty()) return {};
    const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
                                         nullptr, 0, nullptr, nullptr);
    if (size <= 0) return {};
    std::string result(static_cast<std::size_t>(size), '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
                        result.data(), size, nullptr, nullptr);
    return result;
}

std::wstring Utf8ToWide(const std::string& value) {
    if (value.empty()) return {};
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
                                         nullptr, 0);
    if (size <= 0) throw std::runtime_error("Input contains invalid UTF-8.");
    std::wstring result(static_cast<std::size_t>(size), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
                        result.data(), size);
    return result;
}

void AppendUtf8CodePoint(std::string& output, std::uint32_t codePoint) {
    if (codePoint <= 0x7F) {
        output.push_back(static_cast<char>(codePoint));
    } else if (codePoint <= 0x7FF) {
        output.push_back(static_cast<char>(0xC0 | (codePoint >> 6)));
        output.push_back(static_cast<char>(0x80 | (codePoint & 0x3F)));
    } else if (codePoint <= 0xFFFF) {
        output.push_back(static_cast<char>(0xE0 | (codePoint >> 12)));
        output.push_back(static_cast<char>(0x80 | ((codePoint >> 6) & 0x3F)));
        output.push_back(static_cast<char>(0x80 | (codePoint & 0x3F)));
    } else {
        output.push_back(static_cast<char>(0xF0 | (codePoint >> 18)));
        output.push_back(static_cast<char>(0x80 | ((codePoint >> 12) & 0x3F)));
        output.push_back(static_cast<char>(0x80 | ((codePoint >> 6) & 0x3F)));
        output.push_back(static_cast<char>(0x80 | (codePoint & 0x3F)));
    }
}

int HexDigit(const char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return 10 + ch - 'a';
    if (ch >= 'A' && ch <= 'F') return 10 + ch - 'A';
    return -1;
}

bool ReadHexQuad(const std::string& json, std::size_t& cursor, std::uint32_t& value) {
    if (cursor + 4 > json.size()) return false;
    value = 0;
    for (int index = 0; index < 4; ++index) {
        const int digit = HexDigit(json[cursor++]);
        if (digit < 0) return false;
        value = (value << 4U) | static_cast<std::uint32_t>(digit);
    }
    return true;
}

bool JsonStringField(const std::string& json, const std::string& key, std::string& output) {
    const std::string needle = "\"" + key + "\"";
    std::size_t cursor = json.find(needle);
    if (cursor == std::string::npos) return false;
    cursor = json.find(':', cursor + needle.size());
    if (cursor == std::string::npos) return false;
    ++cursor;
    while (cursor < json.size() && std::isspace(static_cast<unsigned char>(json[cursor]))) ++cursor;
    if (cursor >= json.size() || json[cursor++] != '"') return false;

    output.clear();
    while (cursor < json.size()) {
        const char ch = json[cursor++];
        if (ch == '"') return true;
        if (ch != '\\') {
            output.push_back(ch);
            continue;
        }
        if (cursor >= json.size()) return false;
        const char escaped = json[cursor++];
        switch (escaped) {
            case '"': output.push_back('"'); break;
            case '\\': output.push_back('\\'); break;
            case '/': output.push_back('/'); break;
            case 'b': output.push_back('\b'); break;
            case 'f': output.push_back('\f'); break;
            case 'n': output.push_back('\n'); break;
            case 'r': output.push_back('\r'); break;
            case 't': output.push_back('\t'); break;
            case 'u': {
                std::uint32_t first = 0;
                if (!ReadHexQuad(json, cursor, first)) return false;
                if (first >= 0xD800 && first <= 0xDBFF && cursor + 6 <= json.size() &&
                    json[cursor] == '\\' && json[cursor + 1] == 'u') {
                    cursor += 2;
                    std::uint32_t second = 0;
                    if (!ReadHexQuad(json, cursor, second) || second < 0xDC00 || second > 0xDFFF) return false;
                    first = 0x10000 + ((first - 0xD800) << 10U) + (second - 0xDC00);
                }
                AppendUtf8CodePoint(output, first);
                break;
            }
            default: return false;
        }
    }
    return false;
}

std::string HResultText(const HRESULT result) {
    std::ostringstream output;
    output << "HRESULT 0x" << std::uppercase << std::hex << std::setw(8) << std::setfill('0')
           << static_cast<unsigned long>(result);
    return output.str();
}

template <typename Action>
HRESULT RunWithDeadline(const std::string& label, const std::chrono::seconds timeout, Action&& action) {
    std::mutex mutex;
    std::condition_variable condition;
    bool finished = false;
    std::thread watchdog([&]() {
        std::unique_lock lock(mutex);
        if (!condition.wait_for(lock, timeout, [&]() { return finished; })) {
            Emit("fatal", "engine", label + " timed out; terminating the native analysis process.");
            TerminateProcess(GetCurrentProcess(), ERROR_TIMEOUT);
        }
    });
    HRESULT result = E_FAIL;
    try {
        result = action();
    } catch (...) {
        {
            std::lock_guard lock(mutex);
            finished = true;
        }
        condition.notify_one();
        watchdog.join();
        throw;
    }
    {
        std::lock_guard lock(mutex);
        finished = true;
    }
    condition.notify_one();
    watchdog.join();
    return result;
}

class OutputCallbacks final : public IDebugOutputCallbacksWide {
public:
    HRESULT STDMETHODCALLTYPE QueryInterface(REFIID interfaceId, void** object) override {
        if (object == nullptr) return E_POINTER;
        if (IsEqualIID(interfaceId, IID_IUnknown) || IsEqualIID(interfaceId, IID_IDebugOutputCallbacksWide)) {
            *object = static_cast<IDebugOutputCallbacksWide*>(this);
            AddRef();
            return S_OK;
        }
        *object = nullptr;
        return E_NOINTERFACE;
    }

    ULONG STDMETHODCALLTYPE AddRef() override { return static_cast<ULONG>(InterlockedIncrement(&referenceCount_)); }

    ULONG STDMETHODCALLTYPE Release() override {
        const ULONG remaining = static_cast<ULONG>(InterlockedDecrement(&referenceCount_));
        if (remaining == 0) delete this;
        return remaining;
    }

    HRESULT STDMETHODCALLTYPE Output(ULONG, PCWSTR text) override {
        if (text == nullptr) return S_OK;
        std::lock_guard lock(mutex_);
        if (buffer_.size() >= kMaximumCapturedOutput) {
            truncated_ = true;
            return S_OK;
        }
        const std::size_t length = std::wcslen(text);
        const std::size_t remaining = kMaximumCapturedOutput - buffer_.size();
        buffer_.append(text, std::min(length, remaining));
        if (length > remaining) truncated_ = true;
        return S_OK;
    }

    void Clear() {
        std::lock_guard lock(mutex_);
        buffer_.clear();
        truncated_ = false;
    }

    std::string TakeUtf8() {
        std::lock_guard lock(mutex_);
        std::wstring copy = buffer_;
        if (truncated_) copy.append(L"\n[Kernel Dump Agent: output truncated at 2 MiB]\n");
        return WideToUtf8(copy);
    }

private:
    ~OutputCallbacks() = default;
    volatile LONG referenceCount_ = 1;
    std::mutex mutex_;
    std::wstring buffer_;
    bool truncated_ = false;
};

template <typename Interface>
void SafeRelease(Interface*& object) {
    if (object != nullptr) {
        object->Release();
        object = nullptr;
    }
}

struct CommandSpec {
    const wchar_t* command;
    const char* phase;
    const char* category;
    const char* title;
    int timeoutSeconds;
};

std::string ExecuteCommand(IDebugControl7* control, OutputCallbacks* callbacks, const CommandSpec& spec) {
    callbacks->Clear();
    const std::string command = WideToUtf8(spec.command);
    const HRESULT result = RunWithDeadline(
        "Command " + command,
        std::chrono::seconds(spec.timeoutSeconds),
        [&]() { return control->ExecuteWide(DEBUG_OUTCTL_THIS_CLIENT, spec.command,
                                             DEBUG_EXECUTE_DEFAULT | DEBUG_EXECUTE_NO_REPEAT); });
    std::string output = callbacks->TakeUtf8();
    if (FAILED(result)) {
        if (!output.empty() && output.back() != '\n') output.push_back('\n');
        output.append("[Kernel Dump Agent: command failed with " + HResultText(result) + "]");
    }
    Emit("command.output", spec.phase, spec.title, command, spec.category, output);
    return output;
}

unsigned long ParseBugcheckCode(const std::string& output) {
    const std::regex pattern(R"((?:Bugcheck\s+code|BugCheck)\s*[:=]?\s*(?:0x)?([0-9a-fA-F]+))",
                             std::regex_constants::icase);
    std::smatch match;
    if (!std::regex_search(output, match, pattern) || match.size() < 2) return 0;
    try {
        return std::stoul(match[1].str(), nullptr, 16);
    } catch (...) {
        return 0;
    }
}

std::string DumpClassName(const ULONG qualifier) {
    switch (qualifier) {
        case DEBUG_KERNEL_SMALL_DUMP: return "kernel small dump";
        case DEBUG_KERNEL_DUMP: return "kernel dump";
        case DEBUG_KERNEL_ACTIVE_DUMP: return "kernel active dump";
        case DEBUG_KERNEL_FULL_DUMP: return "kernel full dump";
        default: return "kernel dump (qualifier " + std::to_string(qualifier) + ")";
    }
}

bool StartSelfJob() {
    g_job = CreateJobObjectW(nullptr, nullptr);
    if (g_job == nullptr) return false;
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!SetInformationJobObject(g_job, JobObjectExtendedLimitInformation, &limits, sizeof(limits)) ||
        !AssignProcessToJobObject(g_job, GetCurrentProcess())) {
        CloseHandle(g_job);
        g_job = nullptr;
        return false;
    }
    return true;
}

void RunTargetedProbes(IDebugControl7* control,
                       OutputCallbacks* callbacks,
                       const unsigned long bugcheckCode) {
    std::vector<CommandSpec> commands;
    switch (bugcheckCode) {
        case 0xA:
        case 0xD1:
        case 0x3B:
        case 0x7E:
        case 0x139:
            commands.push_back({L"!thread", "targeted", "thread", "故障线程上下文", 60});
            break;
        case 0x101:
            commands.push_back({L"!locks", "targeted", "locks", "内核锁状态", 90});
            commands.push_back({L"!thread", "targeted", "thread", "故障线程上下文", 60});
            break;
        case 0x133:
            commands.push_back({L"!dpcs", "targeted", "thread", "DPC 队列", 90});
            commands.push_back({L"!thread", "targeted", "thread", "故障线程上下文", 60});
            break;
        case 0x9F:
            commands.push_back({L"!poaction", "targeted", "diagnostic", "电源状态与工作队列", 90});
            commands.push_back({L"!irpfind", "targeted", "diagnostic", "未完成 IRP 探针", 120});
            commands.push_back({L"!blackboxpnp", "targeted", "blackbox", "PnP 黑盒记录", 60});
            break;
        case 0x154:
            commands.push_back({L"!blackboxntfs", "targeted", "blackbox", "NTFS 黑盒记录", 60});
            commands.push_back({L"!blackboxbsd", "targeted", "blackbox", "启动状态黑盒记录", 60});
            break;
        case 0x7A:
        case 0xF4:
        case 0xEF:
            commands.push_back({L"!blackboxntfs", "targeted", "blackbox", "NTFS 黑盒记录", 60});
            commands.push_back({L"!blackboxbsd", "targeted", "blackbox", "启动状态黑盒记录", 60});
            break;
        default:
            break;
    }

    if (commands.empty()) {
        Emit("phase.completed", "targeted", "当前 BugCheck 没有额外的白名单探针。");
        return;
    }
    for (const auto& command : commands) ExecuteCommand(control, callbacks, command);
    Emit("phase.completed", "targeted", "定向白名单探针执行完成。");
}

int Analyze(const std::wstring& dumpPath,
            const std::wstring& symbolCache,
            const std::wstring& symbolServer) {
    IDebugClient7* client = nullptr;
    IDebugControl7* control = nullptr;
    IDebugSymbols5* symbols = nullptr;
    auto* callbacks = new OutputCallbacks();

    HRESULT result = DebugCreate(IID_IDebugClient7, reinterpret_cast<void**>(&client));
    if (FAILED(result)) {
        Emit("fatal", "engine", "DebugCreate failed: " + HResultText(result));
        callbacks->Release();
        return 10;
    }
    result = client->QueryInterface(IID_IDebugControl7, reinterpret_cast<void**>(&control));
    if (SUCCEEDED(result)) result = client->QueryInterface(IID_IDebugSymbols5, reinterpret_cast<void**>(&symbols));
    if (FAILED(result) || control == nullptr || symbols == nullptr) {
        Emit("fatal", "engine", "Required DbgEng interfaces are unavailable: " + HResultText(result));
        SafeRelease(symbols);
        SafeRelease(control);
        SafeRelease(client);
        callbacks->Release();
        return 11;
    }
    result = client->SetOutputCallbacksWide(callbacks);
    if (FAILED(result)) {
        Emit("fatal", "engine", "Cannot register DbgEng output callback: " + HResultText(result));
        SafeRelease(symbols);
        SafeRelease(control);
        SafeRelease(client);
        callbacks->Release();
        return 12;
    }

    // 在打开文件之前替换继承的符号搜索路径，离线模式只使用本机缓存。
    std::error_code directoryError;
    std::filesystem::create_directories(symbolCache, directoryError);
    const std::wstring symbolPath = symbolServer.empty()
        ? symbolCache : L"srv*" + symbolCache + L"*" + symbolServer;
    if (directoryError || FAILED(symbols->SetSymbolPathWide(symbolPath.c_str()))) {
        Emit("fatal", "symbols", "无法初始化指定的符号缓存，分析已停止。");
        client->SetOutputCallbacksWide(nullptr);
        callbacks->Release();
        SafeRelease(symbols);
        SafeRelease(control);
        SafeRelease(client);
        return 16;
    }

    Emit("phase.started", "engine", "正在使用内置 DbgEng 只读加载 Dump。");
    callbacks->Clear();
    result = RunWithDeadline("Opening the dump", std::chrono::seconds(180), [&]() {
        const HRESULT openResult = client->OpenDumpFileWide(dumpPath.c_str(), 0);
        if (FAILED(openResult)) return openResult;
        return control->WaitForEvent(DEBUG_WAIT_DEFAULT, INFINITE);
    });
    if (FAILED(result)) {
        const std::string detail = callbacks->TakeUtf8();
        Emit("fatal", "engine", "DbgEng 无法打开该 Dump：" + HResultText(result), {}, {}, detail);
        client->SetOutputCallbacksWide(nullptr);
        callbacks->Release();
        SafeRelease(symbols);
        SafeRelease(control);
        SafeRelease(client);
        return 13;
    }

    ULONG debugClass = DEBUG_CLASS_UNINITIALIZED;
    ULONG qualifier = 0;
    result = control->GetDebuggeeType(&debugClass, &qualifier);
    if (FAILED(result) || debugClass != DEBUG_CLASS_KERNEL) {
        Emit("fatal", "engine", "所选文件不是受支持的 Windows 内核 Dump（不支持用户态 Dump）。");
        client->SetOutputCallbacksWide(nullptr);
        callbacks->Release();
        SafeRelease(symbols);
        SafeRelease(control);
        SafeRelease(client);
        return 14;
    }
    ULONG machine = 0;
    if (FAILED(control->GetActualProcessorType(&machine)) ||
        machine != IMAGE_FILE_MACHINE_AMD64 || control->IsPointer64Bit() != S_OK) {
        Emit("fatal", "engine", "所选 Dump 不是 x64 内核 Dump。");
        client->SetOutputCallbacksWide(nullptr);
        callbacks->Release();
        SafeRelease(symbols);
        SafeRelease(control);
        SafeRelease(client);
        return 15;
    }
    Emit("metadata", {}, {}, {}, {}, {}, DumpClassName(qualifier), "x64");
    Emit("phase.completed", "engine", "内核 Dump 已加载并确认架构为 x64。");

    wchar_t executablePath[32768]{};
    const DWORD executableLength = GetModuleFileNameW(nullptr, executablePath, static_cast<DWORD>(std::size(executablePath)));
    if (executableLength > 0 && executableLength < std::size(executablePath)) {
        const std::filesystem::path privateExtensionPath =
            std::filesystem::path(executablePath).parent_path() / L"extensions";
        const std::wstring extensionCommand = L".extpath \"" + privateExtensionPath.wstring() + L"\"";
        ExecuteCommand(control, callbacks,
                       {extensionCommand.c_str(), "engine", "diagnostic", "固定的应用私有扩展搜索路径", 30});
    }

    Emit("phase.started", "symbols", symbolServer.empty()
        ? "使用本机符号缓存。" : "使用本机缓存和微软 HTTPS 符号服务。");
    ExecuteCommand(control, callbacks, {L".sympath", "symbols", "symbols", "当前符号路径", 30});
    ExecuteCommand(control, callbacks, {L".reload", "symbols", "symbols", "符号加载结果", 180});
    Emit("phase.completed", "symbols", "符号阶段完成；详细结果已作为证据保存。");

    Emit("phase.started", "baseline", "正在执行固定的基础分析命令。");
    // 优先读取结构化停止码。扩展缺失或调试器提示本地化时，仍能保留四个原始参数。
    ULONG bugcheck = 0;
    ULONG64 args[4] = {};
    const HRESULT readResult = RunWithDeadline("ReadBugCheckData", std::chrono::seconds(30), [&]() {
        return control->ReadBugCheckData(&bugcheck, &args[0], &args[1], &args[2], &args[3]);
    });
    if (readResult == S_OK && bugcheck != 0) {
        std::ostringstream text;
        text << "Bugcheck code " << std::hex << std::uppercase << std::setfill('0')
             << std::setw(8) << bugcheck << "\nArguments";
        for (const auto arg : args) text << " " << std::setw(16) << arg;
        Emit("command.output", "baseline", "停止码与参数", "ReadBugCheckData", "bugcheck", text.str());
    } else {
        const std::string fallback = ExecuteCommand(
            control, callbacks, {L".bugcheck", "baseline", "bugcheck", "停止码与参数", 30});
        bugcheck = ParseBugcheckCode(fallback);
    }
    ExecuteCommand(control, callbacks, {L"vertarget", "baseline", "system", "目标系统版本", 30});
    ExecuteCommand(control, callbacks, {L"lm t n", "baseline", "modules", "已加载模块与时间戳", 90});
    ExecuteCommand(control, callbacks, {L"kv", "baseline", "stack", "故障上下文调用堆栈", 60});
    ExecuteCommand(control, callbacks, {L"!analyze -v", "baseline", "diagnostic", "DbgEng 详细自动分析", 180});
    Emit("phase.completed", "baseline", "固定基础分析命令执行完成。");

    Emit("phase.started", "targeted", "正在根据 BugCheck 选择预定义探针。");
    RunTargetedProbes(control, callbacks, bugcheck);

    client->EndSession(DEBUG_END_PASSIVE);
    client->SetOutputCallbacksWide(nullptr);
    callbacks->Release();
    SafeRelease(symbols);
    SafeRelease(control);
    SafeRelease(client);
    Emit("phase.completed", "engine", "DbgEng 本地只读分析已完成。");
    return 0;
}

}  // namespace

int main() {
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    SetConsoleOutputCP(CP_UTF8);
    const HRESULT comResult = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
    if (FAILED(comResult)) {
        Emit("fatal", "engine", "COM initialization failed: " + HResultText(comResult));
        return 2;
    }
    if (!StartSelfJob()) {
        Emit("warning", "engine", "无法创建自终止 Job Object；父进程仍会在取消时终止分析引擎。");
    }

    std::string request;
    if (!std::getline(std::cin, request) || request.size() > 1024U * 1024U) {
        Emit("fatal", "engine", "Missing or oversized analyze.start request.");
        CoUninitialize();
        return 3;
    }
    std::string type;
    std::string dumpPath;
    std::string symbolCache;
    std::string symbolServer;
    if (!JsonStringField(request, "type", type) || type != "analyze.start" ||
        !JsonStringField(request, "dumpPath", dumpPath) ||
        !JsonStringField(request, "symbolCache", symbolCache) ||
        !JsonStringField(request, "symbolServer", symbolServer)) {
        Emit("fatal", "engine", "Invalid analyze.start request.");
        CoUninitialize();
        return 4;
    }

    int exitCode = 5;
    try {
        if (!symbolServer.empty() && symbolServer != "https://msdl.microsoft.com/download/symbols") {
            throw std::runtime_error("Unknown symbol provider.");
        }
        if (dumpPath.empty() || symbolCache.empty() || dumpPath.find('\0') != std::string::npos ||
            symbolCache.find('\0') != std::string::npos || symbolCache.find_first_of(";*") != std::string::npos) {
            throw std::runtime_error("Invalid local path.");
        }
        exitCode = Analyze(Utf8ToWide(dumpPath), Utf8ToWide(symbolCache), Utf8ToWide(symbolServer));
    } catch (const std::exception& error) {
        Emit("fatal", "engine", std::string("Native analysis failed: ") + error.what());
    } catch (...) {
        Emit("fatal", "engine", "Native analysis failed with an unknown error.");
    }
    // 不主动关闭自进程 Job 句柄；操作系统会在进程退出后回收它。若提前关闭，
    // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE 会先终止当前进程并吞掉真实退出码。
    CoUninitialize();
    return exitCode;
}
