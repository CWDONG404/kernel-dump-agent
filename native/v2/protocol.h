#pragma once

#include "../engine-utils.h"

#include <initializer_list>
#include <map>
#include <string_view>
#include <vector>

namespace kda::v2 {

// 协议只有一个平面对象。拒绝嵌套、重复键、未声明选项及非字符串参数。
using Fields = std::map<std::string, std::string, std::less<>>;
Fields ParseRequest(const std::string& line);
void Validate(const Fields& fields, std::initializer_list<std::string_view> optional = {});
std::string Get(const Fields& fields, std::string_view name, std::string fallback = {});
std::string Require(const Fields& fields, std::string_view name);
ULONG Decimal(const std::string& text, ULONG maximum, ULONG minimum = 0);
ULONG Value(const Fields& fields, std::string_view name, ULONG fallback, ULONG maximum, ULONG minimum = 0);

std::string Hex(ULONG64 value, int width = 16);
std::string KeyHex(ULONG64 value, int width = 0);
std::string Quote(const std::string& str);
std::string Array(const std::vector<std::string>& entries);

// Field 接口区分 JSON 值和调试器返回的文本，后者必须转义。
class Object {
    std::string body_;
public:
    void Raw(std::string_view key, const std::string& json);
    void Text(std::string_view key, const std::string& text) { Raw(key, Quote(text)); }
    void Optional(std::string_view key, const std::string& text) { if (!text.empty()) Text(key, text); }
    void Number(std::string_view key, ULONG64 n) { Raw(key, std::to_string(n)); }
    void Flag(std::string_view key, bool value) { Raw(key, value ? "true" : "false"); }
    void Address(std::string_view key, ULONG64 value) { Text(key, Hex(value)); }
    void Page(ULONG total, ULONG offset, ULONG next);
    std::string Json() const { return "{" + body_ + "}"; }
};

struct Result {
    Object data;
    std::string reason;
    std::string output;
    bool ok = true;
    void Partial(const std::string& message);
    std::string Serialize(const std::string& id, const std::string& op, ULONG64 elapsed) const;
};

} // namespace kda::v2
