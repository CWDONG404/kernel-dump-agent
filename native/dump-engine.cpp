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

// 故障位置来自停止码参数。这里不调用扩展，不拼接命令，只读取匹配的 x64 结构。
ULONG64 FaultIP(const ULONG code, const ULONG64* args) {
    switch (code) {
        case 0x7e: case 0x1000007e: case 0x3b: case 0x1e: return args[1];
        case 0xd1: case 0xa: return args[3];
        case 0x50: return args[2];
        default: return 0;
    }
}

template<class T>
bool ReadRecord(IDebugDataSpaces* memory, ULONG64 address, T& record) {
    if (memory == nullptr || address < 0xffff800000000000ULL ||
        address > ~0ULL - sizeof(T)) return false;
    ULONG bytes = 0;
    return memory->ReadVirtual(address, &record, static_cast<ULONG>(sizeof(T)), &bytes) == S_OK &&
           bytes == sizeof(T);
}

struct ModuleAtAddress {
    ULONG matches = 0;
    ULONG index = 0;
    ULONG64 base = 0;
    std::string name;
};

ModuleAtAddress FindModule(IDebugSymbols5* symbols, ULONG64 ip) {
    ModuleAtAddress hit{};
    ULONG loaded = 0, unloaded = 0;
    auto& [found, index, base, imageName] = hit;
    // 全部已加载映像中必须只有一个区间命中。跳过已卸载映像，拒绝有歧义的清单。
    if (symbols->GetNumberModules(&loaded, &unloaded) == S_OK && loaded > 0 && loaded <= 16384) {
        std::vector<DEBUG_MODULE_PARAMETERS> modules(loaded);
        if (symbols->GetModuleParameters(loaded, nullptr, 0, modules.data()) == S_OK) {
            for (ULONG i = 0; i < loaded; ++i) {
                const auto& m = modules[i];
                if (m.Flags & (DEBUG_MODULE_UNLOADED | DEBUG_MODULE_USER_MODE)) continue;
                if (!m.Base || m.Base == DEBUG_INVALID_OFFSET || ip < m.Base || ip - m.Base >= m.Size) continue;
                ++found; index = i; base = m.Base;
            }
        }
    }
    if (found == 1) {
        wchar_t image[1024]{};
        auto hr = symbols->GetModuleNameStringWide(DEBUG_MODNAME_IMAGE, index, base, image, 1024, nullptr);
        if (hr != S_OK || !image[0]) {
            hr = symbols->GetModuleNameStringWide(DEBUG_MODNAME_MODULE, index, base, image, 1024, nullptr);
        }
        if (hr == S_OK) {
            const auto name = WideToUtf8(std::filesystem::path(image).filename().wstring());
            if (!name.empty() && name.size() <= 128 && std::all_of(name.begin(), name.end(),
                [](unsigned char c) { return std::isalnum(c) || c == '.' || c == '-' || c == '_'; })) {
                imageName = name;
            }
        }
    }
    return hit;
}

// 停止码 0x9F/3 的参数 4 是被阻塞的电源请求。只用已匹配内核的类型信息，
// 不假定不同版本 Windows 的结构偏移相同。任一必要字段缺失时放弃设备提名。
struct KernelType {
    IDebugSymbols5* symbols;
    ULONG64 kernel;
    ULONG id = 0;
    ULONG size = 0;

    bool Init(const char* name) {
        return symbols->GetTypeId(kernel, name, &id) == S_OK &&
               symbols->GetTypeSize(kernel, id, &size) == S_OK && size > 0 && size <= 65536;
    }

    template<class T>
    bool Read(IDebugDataSpaces* memory, ULONG64 object, const char* name, T& value) const {
        ULONG offset = 0, fieldType = 0, fieldSize = 0;
        return symbols->GetFieldTypeAndOffset(kernel, id, name, &fieldType, &offset) == S_OK &&
               symbols->GetTypeSize(kernel, fieldType, &fieldSize) == S_OK && fieldSize == sizeof(T) &&
               offset <= size && fieldSize <= size - offset && object <= ~0ULL - offset &&
               ReadRecord(memory, object + offset, value);
    }
};

std::string InspectPowerRequest(IDebugSymbols5* symbols, IDebugDataSpaces* memory, ULONG64 irp) {
    ULONG index = 0;
    ULONG64 nt = 0;
    if (symbols->GetModuleByModuleName("nt", 0, &index, &nt) != S_OK) return {};
    KernelType request{symbols,nt}, location{symbols,nt}, device{symbols,nt}, driver{symbols,nt};
    if (!request.Init("_IRP") || !location.Init("_IO_STACK_LOCATION") ||
        !device.Init("_DEVICE_OBJECT") || !driver.Init("_DRIVER_OBJECT")) return {};
    USHORT type = 0, size = 0;
    UCHAR count = 0, current = 0, major = 0, minor = 0;
    ULONG64 slot = 0, dev = 0, drv = 0, image = 0;
    constexpr USHORT irpType = 6, deviceType = 3, driverType = 4;
    constexpr UCHAR majorPower = 0x16;
    if (!request.Read(memory, irp, "Type", type) || type != irpType ||
        !request.Read(memory, irp, "Size", size) ||
        !request.Read(memory, irp, "StackCount", count) || !count || count > 64 ||
        !request.Read(memory, irp, "CurrentLocation", current) || !current || current > count ||
        !request.Read(memory, irp, "Tail.Overlay.CurrentStackLocation", slot) ||
        irp > ~0ULL - size || request.size + location.size * count > size ||
        slot != irp + request.size + location.size * (current - 1)) return {};
    if (!location.Read(memory, slot, "MajorFunction", major) || major != majorPower ||
        !location.Read(memory, slot, "MinorFunction", minor) || minor > 3 ||
        !location.Read(memory, slot, "DeviceObject", dev) ||
        !device.Read(memory, dev, "Type", type) || type != deviceType ||
        !device.Read(memory, dev, "DriverObject", drv) ||
        !driver.Read(memory, drv, "Type", type) || type != driverType ||
        !driver.Read(memory, drv, "DriverStart", image)) return {};
    const auto hit = FindModule(symbols,image);
    if (hit.matches != 1 || hit.base != image || hit.name.empty()) return {};
    std::ostringstream output;
    output << "Request=" << std::hex << std::setfill('0') << std::setw(16) << irp
           << "\nPowerDeviceImage=" << hit.name << "\nPowerMinor=" << static_cast<unsigned>(minor) << "\n";
    return output.str();
}

void CaptureFault(IDebugClient7* client, IDebugSymbols5* symbols, IDebugControl7* control, ULONG code, const ULONG64* args) {
    const ULONG64 ip = FaultIP(code, args);
    if (!ip) return;
    std::ostringstream text;
    text << "FaultIP=" << std::hex << std::setfill('0') << std::setw(16) << ip << "\n";
    const auto [found, index, base, name] = FindModule(symbols,ip);
    if (found == 1) {
        if (!name.empty()) text << "Image=" << name << "+0x" << (ip - base) << "\n";
        VS_FIXEDFILEINFO info{};
        ULONG bytes = 0;
        if (symbols->GetModuleVersionInformationWide(index, base, L"\\", &info, sizeof(info), &bytes) == S_OK &&
            bytes == sizeof(info) && info.dwSignature == VS_FFI_SIGNATURE &&
            (info.dwFileVersionMS || info.dwFileVersionLS)) {
            text << "FileVersion=" << std::dec << HIWORD(info.dwFileVersionMS) << "." << LOWORD(info.dwFileVersionMS)
                 << "." << HIWORD(info.dwFileVersionLS) << "." << LOWORD(info.dwFileVersionLS) << "\n";
        }
    } else text << (found > 1 ? "Mapping=ambiguous\n" : "Mapping=missing\n");

    IDebugDataSpaces* memory = nullptr;
    client->QueryInterface(IID_IDebugDataSpaces, reinterpret_cast<void**>(&memory));
    if (code == 0x7e || code == 0x1000007e || code == 0x3b) {
        if (code != 0x3b) {
            EXCEPTION_RECORD64 ex{};
            const bool complete = ReadRecord(memory, args[2], ex) && ex.ExceptionCode != 0 &&
                                  ex.ExceptionAddress != 0 && ex.NumberParameters <= EXCEPTION_MAXIMUM_PARAMETERS;
            const bool match = ex.ExceptionAddress == ip && ex.ExceptionCode == static_cast<ULONG>(args[0]);
            text << "ExceptionRecord=" << (!complete ? "missing" : match ? "match" : "mismatch") << "\n";
            if (complete && match && ex.ExceptionCode == EXCEPTION_ACCESS_VIOLATION && ex.NumberParameters >= 2) {
                const ULONG64 op = ex.ExceptionInformation[0];
                if (op == 0 || op == 1 || op == 8) text << "Access=" << (op == 8 ? "execute" : op == 1 ? "write" : "read") << "\n";
            }
        }
        CONTEXT context{};
        const bool complete = ReadRecord(memory, code == 0x3b ? args[2] : args[3], context) &&
            (context.ContextFlags & CONTEXT_CONTROL) == CONTEXT_CONTROL && context.Rip != 0;
        text << "ContextIP=" << (!complete ? "missing" : context.Rip == ip ? "match" : "mismatch") << "\n";
    }
    // 只记录现场助记符与宽泛类型。禁止输出字节、操作数、寄存器名或反汇编原文。
    if (memory != nullptr && found == 1 && ip >= 0xffff800000000000ULL) {
        BYTE buffer[15]{};
        ULONG bytes = 0;
        const auto dataResult = memory->ReadVirtual(ip, buffer, 15, &bytes);
        if (dataResult == S_OK && bytes > 0) {
            wchar_t instruction[512]{};
            ULONG64 end = 0;
            ULONG count = 0;
            const auto hr = control->DisassembleWide(ip, 0, instruction, 512, &count, &end);
            if (hr == S_OK &&
                end > ip && end - ip <= bytes) {
                const std::wstring rendered(instruction);
                const std::wregex syntax(LR"(^\s*[0-9A-Fa-f`]+\s+[0-9A-Fa-f]+\s+([A-Za-z][A-Za-z0-9]{1,17})\b)");
                std::wsmatch parts;
                if (std::regex_search(rendered, parts, syntax)) {
                    const auto mnemonic = parts[1].str();
                    text << "Mnemonic=" << WideToUtf8(mnemonic) << "\n";
                    if (mnemonic == L"mov" || mnemonic == L"MOV") {
                        const auto operands = parts.suffix().str();
                        // 只识别寄存器操作数或显式内存形式，不凭 MOV 断定访问了特权寄存器。
                        const auto flags = std::regex_constants::icase;
                        const std::wregex special(LR"((?:^|,)\s*(?:cr[0-9]{1,2}|dr[0-9]{1,2})\s*(?:,|$))", flags);
                        const std::wregex segment(LR"((?:^|,)\s*(?:ds|es|fs|gs|ss|cs)\s*(?:,|$))", flags);
                        if (std::regex_search(operands, special)) text << "OperandClass=system_register\n";
                        else if (std::regex_search(operands, segment)) text << "OperandClass=segment_register\n";
                        else if (operands.find(L'[') != std::wstring::npos && operands.find(L']') != std::wstring::npos)
                            text << "OperandClass=memory\n";
                    }
                }
            }
        }
    }
    SafeRelease(memory);
    Emit("command.output", "baseline", "故障地址与异常现场核验", "FaultContext", "diagnostic", text.str());
}

bool KernelSymbolsLoaded(IDebugSymbols5* symbols) {
    ULONG index = 0;
    ULONG64 base = 0;
    DEBUG_MODULE_PARAMETERS module{};
    return symbols->GetModuleByModuleName("nt", 0, &index, &base) == S_OK &&
        symbols->GetModuleParameters(1, &base, 0, &module) == S_OK &&
        (module.SymbolType == DEBUG_SYMTYPE_PDB || module.SymbolType == DEBUG_SYMTYPE_DIA);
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
    const std::wstring symbolPath = symbolCache + L";srv*" + symbolCache;
    control->AddEngineOptions(DEBUG_ENGOPT_DISABLE_EXECUTION_COMMANDS | DEBUG_ENGOPT_DISABLE_MANAGED_SUPPORT |
                              DEBUG_ENGOPT_DISALLOW_NETWORK_PATHS);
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

    Emit("phase.started", "baseline", "正在读取蓝屏原因和故障地址。");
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
    // 先取得无需私有符号的证据。即使联网补符号超时，已经得到的结论仍可使用。
    ExecuteCommand(control, callbacks, {L"lm t n", "baseline", "modules", "崩溃时的模块地址范围", 30});
    if (readResult == S_OK && bugcheck != 0) {
        RunWithDeadline("FaultContext", std::chrono::seconds(20), [&]() {
            CaptureFault(client, symbols, control, bugcheck, args);
            return S_OK;
        });
    }
    ExecuteCommand(control, callbacks, {L"vertarget", "baseline", "system", "目标系统版本", 20});
    Emit("phase.started", "symbols", "正在自动匹配本机缓存的 Windows 符号。");
    // 只强制加载内核，不扫描所有厂商的私有符号。离线路径包含普通目录和本机符号库。
    ExecuteCommand(control, callbacks, {L".reload /f nt", "symbols", "symbols", "本机内核符号匹配", 25});
    bool loaded = KernelSymbolsLoaded(symbols);
    if (!loaded && !symbolServer.empty()) {
        Emit("phase.started", "symbols", "缓存未命中，正在从微软补充内核符号。");
        const std::wstring network = L"srv*" + symbolCache + L"*" + symbolServer;
        if (SUCCEEDED(symbols->SetSymbolPathWide(network.c_str()))) {
            ExecuteCommand(control, callbacks, {L".reload /f nt", "symbols", "symbols", "从微软补充内核符号", 35});
            loaded = KernelSymbolsLoaded(symbols);
            if (FAILED(symbols->SetSymbolPathWide(symbolPath.c_str()))) {
                Emit("fatal", "symbols", "恢复本机符号路径失败，已停止补查。");
                return 17;
            }
        }
    }
    Emit("command.output", "symbols", "内核符号匹配结果", "KernelSymbols", "symbols",
         loaded ? "Kernel symbols loaded" : "Kernel symbols unavailable");
    Emit("phase.completed", "symbols", loaded ? "已匹配 Windows 内核符号。" :
        "未找到匹配的内核符号，继续使用模块范围和偏移定位。");
    if (loaded && readResult == S_OK && bugcheck == 0x9f && args[0] == 3 && args[3]) {
        RunWithDeadline("PowerRequest", std::chrono::seconds(15), [&]() {
            IDebugDataSpaces* memory = nullptr;
            if (client->QueryInterface(IID_IDebugDataSpaces, reinterpret_cast<void**>(&memory)) == S_OK) {
                const auto observation = InspectPowerRequest(symbols, memory, args[3]);
                SafeRelease(memory);
                if (!observation.empty()) {
                    Emit("command.output", "baseline", "超时电源请求的当前设备层", "PowerRequest", "diagnostic", observation);
                }
            }
            return S_OK;
        });
    }
    ExecuteCommand(control, callbacks, {L"kv", "baseline", "stack", "故障线程调用栈", 35});
    Emit("phase.completed", "baseline", "已核对故障现场和模块范围。");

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
