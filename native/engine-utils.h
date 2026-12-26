#pragma once

#include <windows.h>
#include <dbgeng.h>

#include <cstdint>
#include <iomanip>
#include <sstream>
#include <stdexcept>
#include <string>

namespace kda {

inline std::string JsonEscape(const std::string& value) {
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

inline std::string WideToUtf8(const std::wstring& value) {
    if (value.empty()) return {};
    const int size = WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
                                         nullptr, 0, nullptr, nullptr);
    if (size <= 0) return {};
    std::string result(static_cast<std::size_t>(size), '\0');
    WideCharToMultiByte(CP_UTF8, WC_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
                        result.data(), size, nullptr, nullptr);
    return result;
}

inline std::wstring Utf8ToWide(const std::string& value) {
    if (value.empty()) return {};
    const int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
                                         nullptr, 0);
    if (size <= 0) throw std::runtime_error("Input contains invalid UTF-8.");
    std::wstring result(static_cast<std::size_t>(size), L'\0');
    MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, value.data(), static_cast<int>(value.size()),
                        result.data(), size);
    return result;
}

inline void AppendUtf8CodePoint(std::string& output, std::uint32_t codePoint) {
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

inline int HexDigit(const char ch) {
    if (ch >= '0' && ch <= '9') return ch - '0';
    if (ch >= 'a' && ch <= 'f') return 10 + ch - 'a';
    if (ch >= 'A' && ch <= 'F') return 10 + ch - 'A';
    return -1;
}

inline bool ReadHexQuad(const std::string& json, std::size_t& cursor, std::uint32_t& value) {
    if (cursor + 4 > json.size()) return false;
    value = 0;
    for (int index = 0; index < 4; ++index) {
        const int digit = HexDigit(json[cursor++]);
        if (digit < 0) return false;
        value = (value << 4U) | static_cast<std::uint32_t>(digit);
    }
    return true;
}

inline std::string HResultText(const HRESULT result) {
    std::ostringstream output;
    output << "HRESULT 0x" << std::uppercase << std::hex << std::setw(8) << std::setfill('0')
           << static_cast<unsigned long>(result);
    return output.str();
}

inline std::string DumpClassName(const ULONG qualifier) {
    switch (qualifier) {
        case DEBUG_KERNEL_SMALL_DUMP: return "kernel small dump";
        case DEBUG_KERNEL_DUMP: return "kernel dump";
        case DEBUG_KERNEL_ACTIVE_DUMP: return "kernel active dump";
        case DEBUG_KERNEL_FULL_DUMP: return "kernel full dump";
        default: return "kernel dump (qualifier " + std::to_string(qualifier) + ")";
    }
}

// 故障位置来自停止码参数。这里不调用扩展，不拼接命令，只读取匹配的 x64 结构。
inline ULONG64 FaultIP(const ULONG code, const ULONG64* args) {
    switch (code) {
        case 0x7e: case 0x1000007e: case 0x3b: case 0x1e: return args[1];
        case 0xd1: case 0xa: return args[3];
        case 0x50: return args[2];
        default: return 0;
    }
}

template<class T>
inline bool ReadRecord(IDebugDataSpaces* memory, ULONG64 address, T& record) {
    if (memory == nullptr || address < 0xffff800000000000ULL ||
        address > ~0ULL - sizeof(T)) return false;
    ULONG bytes = 0;
    return memory->ReadVirtual(address, &record, static_cast<ULONG>(sizeof(T)), &bytes) == S_OK &&
           bytes == sizeof(T);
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

} // namespace kda
