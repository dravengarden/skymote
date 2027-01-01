const LETTERS = "0123456789abcdefghjkmnpqrstvwxyz";

/** A random id that a model can copy without mistakes: a short word, then letters of which none look alike. 256 is a multiple of 32, so none is favoured. */
export const newId = (prefix: string, length = 10) => `${prefix}-${Array.from(crypto.getRandomValues(new Uint8Array(length)), (byte) => LETTERS[byte % 32]).join("")}`;
