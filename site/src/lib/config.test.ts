import { describe, expect, it } from "vitest";
import { youtubeEmbedUrl } from "./config";

describe("youtubeEmbedUrl", () => {
  const embed = "https://www.youtube-nocookie.com/embed/5h9RL0-MTM8";

  it("embeds watch and short links through the privacy-enhanced host", () => {
    expect(youtubeEmbedUrl("https://www.youtube.com/watch?v=5h9RL0-MTM8")).toBe(embed);
    expect(youtubeEmbedUrl("https://youtube.com/watch?v=5h9RL0-MTM8&t=10")).toBe(embed);
    expect(youtubeEmbedUrl("https://m.youtube.com/watch?v=5h9RL0-MTM8")).toBe(embed);
    expect(youtubeEmbedUrl("https://youtu.be/5h9RL0-MTM8")).toBe(embed);
  });

  it("embeds nothing for other hosts or malformed ids", () => {
    for (const url of [
      "https://example.com/watch?v=5h9RL0-MTM8",
      "https://youtube.com.example.com/watch?v=5h9RL0-MTM8",
      "https://www.youtube.com/watch?v=short",
      "https://www.youtube.com/watch?v=5h9RL0-MTM8%22onload",
      "https://youtu.be/5h9RL0-MTM8/extra",
      "https://cdn.example.com/demo.mp4",
      "not a url",
    ]) {
      expect(youtubeEmbedUrl(url)).toBe("");
    }
  });
});
