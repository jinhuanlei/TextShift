// Render model output as plain text, including Markdown links and image syntax.
export function plain(text: string) {
  return text.replace(/([\\\u0060*_{}[\]()<>#+.!|~&-])/g, "\\$1").replaceAll("\n", "  \n");
}
