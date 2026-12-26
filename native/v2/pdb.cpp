#include "image.h"

#include <algorithm>
#include <cstring>

namespace kda::v2 {
namespace {

// 只读取 MSF 7 容器元数据和两个身份流头。调试器是否真正加载由另一个接口确认。
// 不能把信息流的 Age 直接等同于 PE 的 Age，公开精简符号常见信息流 Age 更大。
struct MsfHeader {
    char magic[32];
    DWORD block, freeMap, count, directorySize, reserved, map;
};
struct InfoPrefix { DWORD version, signature, age; GUID guid; };
struct DbiPrefix { DWORD signature, version, age; };
static_assert(sizeof(MsfHeader) == 56 && sizeof(InfoPrefix) == 28 && sizeof(DbiPrefix) == 12);

class SymbolFile {
    HANDLE file_;
    ULONG64 length_{};
public:
    explicit SymbolFile(const fs::path& path)
        : file_(CreateFileW(path.c_str(), GENERIC_READ, FILE_SHARE_READ, nullptr, OPEN_EXISTING,
                            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, nullptr)) {
        LARGE_INTEGER length{};
        BY_HANDLE_FILE_INFORMATION info{};
        if (file_ != INVALID_HANDLE_VALUE && GetFileInformationByHandle(file_, &info) &&
            !(info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) &&
            GetFileSizeEx(file_, &length) && length.QuadPart > 0) length_ = length.QuadPart;
    }
    ~SymbolFile() { if (file_ != INVALID_HANDLE_VALUE) CloseHandle(file_); }
    SymbolFile(const SymbolFile&) = delete;
    SymbolFile& operator=(const SymbolFile&) = delete;
    ULONG64 Size() const { return length_; }
    bool Read(ULONG64 offset, void* dst, DWORD length) const {
        if (offset > length_ || length > length_ - offset) return false;
        LARGE_INTEGER pos{};
        pos.QuadPart = offset;
        DWORD bytes{};
        return SetFilePointerEx(file_, pos, nullptr, FILE_BEGIN) && ReadFile(file_, dst, length, &bytes, nullptr) &&
               bytes == length;
    }
};

} // namespace

PdbIdentity CheckPdb(const fs::path& path) {
    if (!LocalPath(path, false)) return {};
    SymbolFile file(path);
    MsfHeader msf{};
    constexpr char magic[] = "Microsoft C/C++ MSF 7.00\r\n\x1a" "DS\0\0";
    static_assert(sizeof(magic) == sizeof(msf.magic));
    if (!file.Read(0, &msf, sizeof(msf)) || std::memcmp(msf.magic, magic, sizeof(magic))) return {};
    const ULONG64 block = msf.block;
    if ((block != 512 && block != 1024 && block != 2048 && block != 4096) ||
        (msf.freeMap != 1 && msf.freeMap != 2) || block * msf.count != file.Size() ||
        msf.directorySize < 16 || msf.directorySize % 4 || msf.directorySize > block * block / 4) return {};
    const auto pages = [block](DWORD bytes) { return (bytes + block - 1) / block; };
    // 单页索引最多指向 4 MiB 目录，不按输入文件总长度分配内存。
    std::vector<DWORD> map(static_cast<std::size_t>(pages(msf.directorySize)));
    std::vector<DWORD> directory(msf.directorySize / 4);
    std::set<DWORD> reserved;
    auto usable = [&](DWORD number) {
        return number && number < msf.count && number % block != 1 && number % block != 2 &&
               !reserved.contains(number);
    };
    if (!usable(msf.map) || !file.Read(msf.map * block, map.data(), static_cast<DWORD>(map.size() * 4))) return {};
    reserved.insert(msf.map);
    for (std::size_t i = 0; i < map.size(); ++i) {
        const auto length = std::min(block, msf.directorySize - i * block);
        if (!usable(map[i]) || !file.Read(map[i] * block, directory.data() + i * block / 4, static_cast<DWORD>(length)))
            return {};
        reserved.insert(map[i]);
    }
    const auto streams = directory[0];
    if (streams < 2 || streams >= directory.size()) return {};
    std::size_t index = streams + 1;
    InfoPrefix info{};
    DbiPrefix dbi{};
    for (DWORD i = 0; i < streams; ++i) {
        DWORD bytes = directory[i + 1];
        if (!bytes || bytes == MAXDWORD) continue;
        auto count = pages(bytes);
        if (count > directory.size() - index) return {};
        if (i == 1 || i == 3) {
            const auto first = directory[index];
            if (!usable(first)) return {};
            reserved.insert(first);
            if (i == 1) {
                if (bytes < sizeof(info) || !file.Read(first * block, &info, sizeof(info))) return {};
            } else if (bytes < 64 || !file.Read(first * block, &dbi, sizeof(dbi)) ||
                       dbi.signature != MAXDWORD || dbi.version < 19990903) return {};
        }
        index += static_cast<std::size_t>(count);
    }
    if (index != directory.size() || !info.age || info.age < dbi.age ||
        (info.version != 20000404 && info.version != 20030901 && info.version != 20091201 &&
         info.version != 20140508)) return {};
    const auto effectiveAge = dbi.age ? dbi.age : info.age;
    // 不依赖 DIA 才能识别候选文件。DbgHelp 若能读到索引，也必须与本地身份流一致。
    SYMSRV_INDEX_INFOW check{};
    check.sizeofstruct = sizeof(check);
    if (SymSrvGetFileIndexInfoW(path.c_str(), &check, 0) &&
        (check.guid != info.guid || check.age != effectiveAge)) return {};
    return {GuidKey(info.guid), effectiveAge, info.age, dbi.age};
}

} // namespace kda::v2
