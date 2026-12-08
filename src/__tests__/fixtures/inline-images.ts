export const redPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWP4z8DwHwAFAAH/e+m+7wAAAABJRU5ErkJggg==";
export const bluePng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWNgYPj/HwADAgH/FAeIXAAAAABJRU5ErkJggg==";

const red = { type: "image", mimeType: "image/png", data: redPng } as const;
const blue = { type: "image", mimeType: "image/png", data: bluePng } as const;

export const acpImageCases = [
  { name: "one image", capability: true, images: [red], expectedImages: [red] },
  { name: "two images", capability: true, images: [red, blue], expectedImages: [red, blue] },
  { name: "omitted images", capability: true, images: undefined, expectedImages: [] },
  { name: "empty images", capability: true, images: [], expectedImages: [] },
  { name: "image capability false", capability: false, images: [red], expectedImages: [] },
  { name: "image capability missing", capability: undefined, images: [red], expectedImages: [] },
];
