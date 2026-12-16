// Two-letter monogram from a full name: "Ada Lovelace" -> "AL". Used by the
// header chip and the profile card so the avatar always matches the name
// next to it.
export default function initials(fullName) {
  return String(fullName || '')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((part) => part.charAt(0).toUpperCase())
    .join('');
}
