#include "protocol.h"

#include <algorithm>
#include <charconv>

namespace kda::v2 {
namespace {

[[noreturn]] void Invalid() {
    throw std::runtime_error("请求格式错误，只接受扁平的 UTF-8 JSON 字符串对象。");
}

class RequestParser {
    const std::string& input_;
    std::size_t pos_ = 0;

    bool Take(char token) {
        while (pos_ < input_.size() && (input_[pos_] == ' ' || input_[pos_] == '\r' || input_[pos_] == '\t')) ++pos_;
        if (pos_ == input_.size() || input_[pos_] != token) return false;
        ++pos_;
        return true;
    }

    std::string String() {
        if (!Take('"')) Invalid();
        std::string value;
        while (pos_ < input_.size()) {
            const char ch = input_[pos_++];
            if (ch == '"') {
                // 校验 UTF-8 和路径截断字符。协议不需要传递换行或其他控制字符。
                Utf8ToWide(value);
                if (std::any_of(value.begin(), value.end(), [](unsigned char c) {return c < 32 || c == 127;}))
                    Invalid();
                return value;
            }
            if (ch != '\\') {
                value += ch;
                continue;
            }
            if (pos_ >= input_.size()) Invalid();
            char escaped = input_[pos_++];
            if (escaped == '"' || escaped == '\\' || escaped == '/') value += escaped;
            else if (escaped == 'u') {
                uint32_t first = 0;
                if (!ReadHexQuad(input_, pos_, first)) Invalid();
                if (first >= 0xd800 && first <= 0xdbff) {
                    if (input_.compare(pos_, 2, "\\u") != 0) Invalid();
                    pos_ += 2;
                    uint32_t second = 0;
                    if (!ReadHexQuad(input_, pos_, second) || second < 0xdc00 || second > 0xdfff) Invalid();
                    first = ((first - 0xd800) << 10) + second - 0xdc00 + 0x10000;
                } else if (first >= 0xdc00 && first <= 0xdfff) Invalid();
                AppendUtf8CodePoint(value, first);
            } else Invalid();
        }
        Invalid();
    }

public:
    explicit RequestParser(const std::string& input) : input_(input) {}
    Fields Parse() {
        Fields fields;
        if (!Take('{')) Invalid();
        do {
            auto key = String();
            if (key.empty() || key.size() > 24 || fields.size() >= 8 || !Take(':')) Invalid();
            if (!fields.emplace(key, String()).second) Invalid();
        } while (Take(','));
        if (!Take('}')) Invalid();
        if (Take('}') || pos_ != input_.size()) Invalid();
        return fields;
    }
};

} // namespace

Fields ParseRequest(const std::string& line) {
    return RequestParser(line).Parse();
}

void Validate(const Fields& fields, std::initializer_list<std::string_view> optional) {
    for (const auto& [key, _] : fields) {
        if (key != "id" && key != "op" && std::find(optional.begin(), optional.end(), key) == optional.end())
            throw std::runtime_error("该操作不接受额外参数。");
    }
}

std::string Get(const Fields& fields, std::string_view name, std::string fallback) {
    const auto it = fields.find(name);
    return it != fields.end() ? it->second : fallback;
}

std::string Require(const Fields& fields, std::string_view name) {
    const auto value = Get(fields, name);
    if (value.empty()) throw std::runtime_error("缺少请求参数 " + std::string(name));
    return value;
}

ULONG Decimal(const std::string& text, ULONG maximum, ULONG minimum) {
    ULONG n = 0;
    const auto parsed = std::from_chars(text.data(), text.data() + text.size(), n);
    if (parsed.ec != std::errc{} || parsed.ptr != text.data() + text.size() || n > maximum || n < minimum)
        throw std::runtime_error("数值参数不在允许范围内。");
    return n;
}

ULONG Value(const Fields& fields, std::string_view name, ULONG fallback, ULONG maximum, ULONG minimum) {
    const auto it = fields.find(name);
    return it == fields.end() ? fallback : Decimal(it->second, maximum, minimum);
}

std::string Hex(ULONG64 value, int width) {
    std::ostringstream out;
    out << "0x" << std::hex << std::setfill('0') << std::setw(width) << value;
    return out.str();
}

std::string KeyHex(ULONG64 value, int width) {
    std::ostringstream out;
    out << std::uppercase << std::hex << std::setfill('0') << std::setw(width) << value;
    return out.str();
}

std::string Quote(const std::string& str) {
    return "\"" + JsonEscape(str) + "\"";
}

std::string Array(const std::vector<std::string>& entries) {
    std::string out = "[";
    for (const auto& entry : entries) {
        if (out.size() > 1) out += ',';
        out += entry;
    }
    return out + "]";
}

void Object::Raw(std::string_view key, const std::string& json) {
    if (!body_.empty()) body_ += ',';
    body_ += Quote(std::string(key)) + ":" + json;
}

void Object::Page(ULONG total, ULONG offset, ULONG next) {
    Number("total", total);
    Number("offset", offset);
    Raw("nextOffset", next < total ? std::to_string(next) : "null");
}

void Result::Partial(const std::string& message) {
    if (reason.size() > 1536 || message.empty()) return;
    if (!reason.empty()) reason += " ";
    reason += message;
}

std::string Result::Serialize(const std::string& id, const std::string& op, ULONG64 elapsed) const {
    Object obj;
    obj.Text("id", id);
    obj.Text("op", op);
    obj.Flag("ok", ok);
    obj.Flag("complete", ok && reason.empty());
    obj.Optional("reason", reason);
    obj.Raw("data", ok ? data.Json() : "{}");
    obj.Text("output", output);
    obj.Number("elapsedMs", elapsed);
    return obj.Json();
}

} // namespace kda::v2
