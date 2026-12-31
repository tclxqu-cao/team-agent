export function normalizePhone(value) {
  const input = typeof value === "string" ? value.trim() : "";
  const phone = /^1\d{10}$/.test(input) ? `+86${input}` : input;
  if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw Object.assign(new Error("请输入手机号，国际号码请带国家区号"), { status: 400 });
  return phone;
}
