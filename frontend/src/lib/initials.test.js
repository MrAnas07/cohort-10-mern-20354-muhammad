import initials from './initials';

// Monogram rules for the user chip and profile avatar.
describe('initials', () => {
  it('takes the first letter of the first two words', () => {
    expect(initials('Ada Lovelace')).toBe('AL');
    expect(initials('Ada Byron King Lovelace')).toBe('AB');
  });

  it('tolerates extra whitespace and single names', () => {
    expect(initials('  ada   lovelace  ')).toBe('AL');
    expect(initials('Ada')).toBe('A');
  });

  it('returns an empty monogram when there is nothing to show', () => {
    expect(initials('')).toBe('');
    expect(initials('   ')).toBe('');
    expect(initials(undefined)).toBe('');
    expect(initials(null)).toBe('');
  });
});
