#include "image.h"

#include <algorithm>
#include <cstring>

namespace kda::v2 {
std::string GuidKey(const GUID& id) {
    if (id == GUID{}) return {};
    auto key = KeyHex(id.Data1, 8) + KeyHex(id.Data2, 4) + KeyHex(id.Data3, 4);
    for (auto b : id.Data4) key += KeyHex(b, 2);
    return key;
}

std::string FileVersion(const VS_FIXEDFILEINFO& info) {
    if (info.dwSignature != VS_FFI_SIGNATURE || (!info.dwFileVersionMS && !info.dwFileVersionLS)) return {};
    return std::to_string(HIWORD(info.dwFileVersionMS)) + "." + std::to_string(LOWORD(info.dwFileVersionMS)) + "." +
           std::to_string(HIWORD(info.dwFileVersionLS)) + "." + std::to_string(LOWORD(info.dwFileVersionLS));
}

namespace {

template<class T>
bool Fits(T offset, T length, T size) {
    return offset <= size && length <= size - offset;
}

// PE 仅从转储或经过授权的本机路径读取。文件偏移与目标 RVA 始终分开。
class PeImage {
    const Module& item_;
    IDebugDataSpaces* memory_;
    HANDLE file_ = INVALID_HANDLE_VALUE;
    ULONG64 length_{};
    IMAGE_OPTIONAL_HEADER64 header_{};
    std::vector<IMAGE_SECTION_HEADER> sections_;

    bool Bytes(DWORD offset, void* dst, DWORD length) const {
        if (!Fits<ULONG64>(offset, length, length_)) return false;
        DWORD read{};
        if (memory_) {
            return memory_->ReadVirtual(item_.params.Base + offset, dst, length, &read) == S_OK && read == length;
        }
        LARGE_INTEGER pos{};
        pos.QuadPart = offset;
        return SetFilePointerEx(file_, pos, nullptr, FILE_BEGIN) &&
               ReadFile(file_, dst, length, &read, nullptr) && read == length;
    }

    bool Rva(DWORD rva, void* dst, DWORD length) const {
        if (!Fits(rva, length, header_.SizeOfImage)) return false;
        if (memory_ || Fits(rva, length, header_.SizeOfHeaders)) return Bytes(rva, dst, length);
        for (const auto& section : sections_) {
            if (rva < section.VirtualAddress) continue;
            auto delta = rva - section.VirtualAddress;
            if (Fits(delta, length, section.SizeOfRawData) && section.PointerToRawData <= MAXDWORD - delta)
                return Bytes(section.PointerToRawData + delta, dst, length);
        }
        return false;
    }

    template<class T>
    bool Entry(DWORD table, DWORD index, T& value) const {
        if (!table || index > (MAXDWORD - table) / sizeof(T)) return false;
        return Rva(table + index * static_cast<DWORD>(sizeof(T)), &value, sizeof(T));
    }

    IMAGE_DATA_DIRECTORY Directory(ULONG index) const {
        if (index >= header_.NumberOfRvaAndSizes) return {};
        auto dir = header_.DataDirectory[index];
        if (!dir.VirtualAddress || !Fits(dir.VirtualAddress, dir.Size, header_.SizeOfImage)) return {};
        return dir;
    }

public:
    PeImage(const Module& item, IDebugDataSpaces* memory)
        : item_(item), memory_(memory), length_(item.params.Size) {}

    PeImage(const PeImage&) = delete;
    PeImage& operator=(const PeImage&) = delete;
    ~PeImage() { if (file_ != INVALID_HANDLE_VALUE) CloseHandle(file_); }

    bool Open(const fs::path& path = {}) {
        if (!memory_) {
            if (!LocalPath(path, false)) return false;
            file_ = CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                                FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
            LARGE_INTEGER size{};
            BY_HANDLE_FILE_INFORMATION attr{};
            if (file_ == INVALID_HANDLE_VALUE || !GetFileSizeEx(file_, &size) || size.QuadPart <= 0 ||
                !GetFileInformationByHandle(file_, &attr) || (attr.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT))
                return false;
            length_ = size.QuadPart;
        } else if (!KernelAddress(item_.params.Base)) return false;
        IMAGE_DOS_HEADER dos{};
        IMAGE_NT_HEADERS64 nt{};
        if (!Bytes(0, &dos, sizeof(dos)) || dos.e_magic != IMAGE_DOS_SIGNATURE ||
            dos.e_lfanew < static_cast<LONG>(sizeof(dos)) || dos.e_lfanew > 1024 * 1024 ||
            !Bytes(dos.e_lfanew, &nt, sizeof(nt)) || nt.Signature != IMAGE_NT_SIGNATURE ||
            nt.FileHeader.Machine != IMAGE_FILE_MACHINE_AMD64 ||
            nt.FileHeader.SizeOfOptionalHeader != sizeof(IMAGE_OPTIONAL_HEADER64) ||
            nt.OptionalHeader.Magic != IMAGE_NT_OPTIONAL_HDR64_MAGIC ||
            nt.OptionalHeader.SizeOfImage != item_.params.Size ||
            nt.FileHeader.TimeDateStamp != item_.params.TimeDateStamp ||
            (item_.params.Checksum && nt.OptionalHeader.CheckSum && item_.params.Checksum != nt.OptionalHeader.CheckSum))
            return false;
        header_ = nt.OptionalHeader;
        if (memory_) return true;
        if (!nt.FileHeader.NumberOfSections || nt.FileHeader.NumberOfSections > 96) return false;
        sections_.resize(nt.FileHeader.NumberOfSections);
        return Bytes(static_cast<DWORD>(dos.e_lfanew) + sizeof(nt), sections_.data(),
                     static_cast<DWORD>(sections_.size() * sizeof(IMAGE_SECTION_HEADER)));
    }

    CodeView Rsds() const {
        auto dir = Directory(IMAGE_DIRECTORY_ENTRY_DEBUG);
        if (dir.Size % sizeof(IMAGE_DEBUG_DIRECTORY) || dir.Size > 128 * sizeof(IMAGE_DEBUG_DIRECTORY)) return {};
        for (DWORD i = 0; i < dir.Size / sizeof(IMAGE_DEBUG_DIRECTORY); ++i) {
            IMAGE_DEBUG_DIRECTORY entry{};
            if (!Entry(dir.VirtualAddress, i, entry)) return {};
            if (entry.Type != IMAGE_DEBUG_TYPE_CODEVIEW || entry.SizeOfData <= 24 || entry.SizeOfData > 4096) continue;
            std::vector<char> raw(entry.SizeOfData);
            bool read = memory_ ? Rva(entry.AddressOfRawData, raw.data(), entry.SizeOfData) :
                                  Bytes(entry.PointerToRawData, raw.data(), entry.SizeOfData);
            if (!read || std::memcmp(raw.data(), "RSDS", 4)) continue;
            const auto start = raw.begin() + 24;
            const auto end = std::find(start, raw.end(), '\0');
            if (end == raw.end()) continue;
            std::string name(start, end);
            name = name.substr(name.find_last_of("\\/") + 1);
            if (!SafeFile(name) || name.size() < 5 || _stricmp(name.c_str() + name.size() - 4, ".pdb")) continue;
            GUID guid{};
            DWORD age{};
            std::memcpy(&guid, raw.data() + 4, sizeof(guid));
            std::memcpy(&age, raw.data() + 20, sizeof(age));
            PdbIdentity identity{GuidKey(guid), age};
            if (identity.Known()) return {name, identity, memory_ ? "dump" : "image"};
        }
        return {};
    }

    std::string Version() const {
        // VS_VERSION_INFO 位于类型、资源名、语言三层目录下。仅取固定版本字段。
        auto dir = Directory(IMAGE_DIRECTORY_ENTRY_RESOURCE);
        DWORD offset{};
        auto read = [&](auto& entry) {
            if (!Fits<DWORD>(offset, sizeof(entry), dir.Size)) return false;
            bool ok = Rva(dir.VirtualAddress + offset, &entry, sizeof(entry));
            offset += sizeof(entry);
            return ok;
        };
        for (unsigned level = 0; level < 3; ++level) {
            IMAGE_RESOURCE_DIRECTORY node{};
            if (!read(node)) return {};
            const ULONG count = node.NumberOfIdEntries + node.NumberOfNamedEntries;
            if (!count || count > 1024) return {};
            bool found = false;
            for (ULONG i = 0; i < count; ++i) {
                IMAGE_RESOURCE_DIRECTORY_ENTRY entry{};
                if (!read(entry)) return {};
                if (entry.NameIsString || (!level && entry.Id != 16) || (level == 1 && entry.Id != 1)) continue;
                if ((entry.DataIsDirectory != 0) != (level < 2)) return {};
                offset = entry.OffsetToData & 0x7fffffff;
                found = true;
                break;
            }
            if (!found) return {};
        }
        IMAGE_RESOURCE_DATA_ENTRY entry{};
        struct VersionHeader {
            WORD length, valueSize, type;
            WCHAR name[16];
            VS_FIXEDFILEINFO value;
        } record{};
        static_assert(offsetof(VersionHeader, value) == 40);
        if (!read(entry) || entry.Size < sizeof(record) || !Rva(entry.OffsetToData, &record, sizeof(record)) ||
            record.type != 0 || record.length < sizeof(record) || record.length > entry.Size ||
            record.valueSize != sizeof(VS_FIXEDFILEINFO) ||
            std::memcmp(record.name, L"VS_VERSION_INFO", sizeof(record.name)) != 0) return {};
        return FileVersion(record.value);
    }

    std::optional<ULONG> NamedExports() const {
        auto dir = Directory(IMAGE_DIRECTORY_ENTRY_EXPORT);
        IMAGE_EXPORT_DIRECTORY table{};
        if (!dir.VirtualAddress || dir.Size < sizeof(table) || !Rva(dir.VirtualAddress, &table, sizeof(table)) ||
            !Fits<ULONG64>(table.AddressOfNames, sizeof(DWORD) * table.NumberOfNames, header_.SizeOfImage) ||
            !Fits<ULONG64>(table.AddressOfNameOrdinals, sizeof(WORD) * table.NumberOfNames, header_.SizeOfImage) ||
            !Fits<ULONG64>(table.AddressOfFunctions, sizeof(DWORD) * table.NumberOfFunctions, header_.SizeOfImage))
            return std::nullopt;
        return table.NumberOfNames;
    }

    std::optional<Export> Lookup(const std::string& name) const {
        auto dir = Directory(IMAGE_DIRECTORY_ENTRY_EXPORT);
        IMAGE_EXPORT_DIRECTORY table{};
        if (dir.Size < sizeof(table) || !Rva(dir.VirtualAddress, &table, sizeof(table))) return std::nullopt;
        // PE 导出名称表按字节序排列。只检查本次指定名称，避免完整枚举不可信数组。
        DWORD left = 0, right = table.NumberOfNames;
        while (left < right) {
            const auto mid = left + (right - left) / 2;
            DWORD address{};
            std::array<char, 257> value{};
            if (!Entry(table.AddressOfNames, mid, address) || name.size() >= value.size() ||
                !Rva(address, value.data(), static_cast<DWORD>(name.size() + 1))) return std::nullopt;
            int cmp = std::strncmp(value.data(), name.c_str(), name.size() + 1);
            if (cmp < 0) left = mid + 1;
            else if (cmp > 0) right = mid;
            else {
                WORD ordinal{};
                DWORD rva{};
                if (!Entry(table.AddressOfNameOrdinals, mid, ordinal) || ordinal >= table.NumberOfFunctions ||
                    !Entry(table.AddressOfFunctions, ordinal, rva) || !rva || rva >= header_.SizeOfImage)
                    return std::nullopt;
                bool forwarded = rva >= dir.VirtualAddress && rva - dir.VirtualAddress < dir.Size;
                return Export{rva, forwarded, memory_ ? "dump" : "image"};
            }
        }
        return std::nullopt;
    }
};

std::array<fs::path, 2> Choices(const fs::path& root, const std::string& name, const std::string& key) {
    const auto file = Utf8ToWide(name);
    return {root / file / Utf8ToWide(key) / file, root / file};
}

} // namespace

bool SafeFile(const std::string& name) {
    if (name.empty() || name.size() > 240 || name.front() == '-' || name.front() == '.' ||
        name.back() == '.' || name.find("..") != name.npos ||
        name.find_first_not_of("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_.-") != name.npos)
        return false;
    const auto stem = name.substr(0, name.find('.'));
    for (const char* reserved : {"AUX", "CON", "NUL", "PRN"}) {
        if (!_stricmp(reserved, stem.c_str())) return false;
    }
    return !(stem.size() == 4 && stem[3] >= '0' && stem[3] <= '9' &&
             (!_strnicmp(stem.c_str(), "COM", 3) || !_strnicmp(stem.c_str(), "LPT", 3)));
}

std::string ImageKey(const Module& item) {
    if (!item.params.Size || !item.params.TimeDateStamp) return {};
    return KeyHex(item.params.TimeDateStamp, 8) + KeyHex(item.params.Size);
}

Files ResolveFiles(const Module& item, IDebugDataSpaces* memory, const std::vector<fs::path>& roots) {
    Files result;
    PeImage fromDump(item, memory);
    if (fromDump.Open()) {
        result.expected = fromDump.Rsds();
        result.version = fromDump.Version();
        if (!result.version.empty()) result.versionFrom = "dump";
        result.namedExports = fromDump.NamedExports();
    }
    const auto imageKey = ImageKey(item);
    if (!imageKey.empty() && SafeFile(item.name)) {
        std::vector<std::string> names{item.name};
        if (!_stricmp(item.name.c_str(), "ntoskrnl.exe")) names.emplace_back("ntkrnlmp.exe");
        if (!_stricmp(item.name.c_str(), "ntkrnlmp.exe")) names.emplace_back("ntoskrnl.exe");
        for (const auto& root : roots) {
            for (const auto& name : names) {
                for (const auto& path : Choices(root, name, imageKey)) {
                    PeImage candidate(item, nullptr);
                    if (!candidate.Open(path)) continue;
                    auto rsds = candidate.Rsds();
                    if (result.expected.identity.Known() && result.expected.identity != rsds.identity) {
                        result.conflictingImage = true;
                        continue;
                    }
                    result.image = path;
                    if (!result.expected.identity.Known()) result.expected = rsds;
                    if (result.version.empty()) {
                        result.version = candidate.Version();
                        if (!result.version.empty()) result.versionFrom = "image";
                    }
                    if (!result.namedExports) result.namedExports = candidate.NamedExports();
                    break;
                }
                if (!result.image.empty()) break;
            }
            if (!result.image.empty()) break;
        }
    }
    const auto& expected = result.expected;
    if (!expected.identity.Known()) return result;
    for (const auto& root : roots) {
        for (const auto& path : Choices(root, expected.name, expected.identity.Key())) {
            if (!LocalPath(path, false)) continue;
            auto id = CheckPdb(path);
            if (result.pdb.empty() || id == expected.identity || (!result.candidate.Known() && id.Known())) {
                result.pdb = path;
                result.candidate = id;
            }
            if (id == expected.identity) return result;
        }
    }
    return result;
}

Export FindExport(const Module& item, IDebugDataSpaces* memory, const Files& files, const std::string& name) {
    PeImage source(item, memory);
    if (source.Open()) if (auto entry = source.Lookup(name)) return *entry;
    PeImage disk(item, nullptr);
    if (!files.image.empty() && disk.Open(files.image))
        if (auto entry = disk.Lookup(name)) return *entry;
    throw std::runtime_error("无法核验指定的具名导出。可用 PE 导出表缺页或未收录该名称。");
}

} // namespace kda::v2
