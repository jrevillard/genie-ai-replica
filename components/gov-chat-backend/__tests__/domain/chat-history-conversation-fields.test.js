// The pure chat-history shaping helpers.
const { documentKey, pickAllowedFields, paginationOf } = require('../../src/domain/chat/history/conversation-fields');

describe('chat-history conversation fields', () => {
  describe('documentKey', () => {
    it('returns the bare key of a full document id', () => {
      expect(documentKey('conversations/abc')).toBe('abc');
      expect(documentKey('messages/m1/x')).toBe('x');
    });

    it('returns a bare key unchanged', () => {
      expect(documentKey('abc')).toBe('abc');
    });
  });

  describe('pickAllowedFields', () => {
    it('keeps only allowed fields', () => {
      expect(pickAllowedFields({ title: 't', evil: 1 }, ['title'])).toEqual({ title: 't' });
    });

    it('treats null exactly like absent (a partial update never erases)', () => {
      expect(
        pickAllowedFields({ title: null, isStarred: undefined, tags: ['a'] }, ['title', 'isStarred', 'tags'])
      ).toEqual({
        tags: ['a']
      });
    });

    it('keeps falsy but meaningful values', () => {
      expect(pickAllowedFields({ isArchived: false, title: '' }, ['isArchived', 'title'])).toEqual({
        isArchived: false,
        title: ''
      });
    });
  });

  describe('paginationOf', () => {
    it('computes pages and the 1-based current page', () => {
      expect(paginationOf(95, 20, 40)).toEqual({ total: 95, limit: 20, offset: 40, pages: 5, currentPage: 3 });
    });

    it('reports one page for an empty result', () => {
      expect(paginationOf(0, 20, 0)).toEqual({ total: 0, limit: 20, offset: 0, pages: 0, currentPage: 1 });
    });
  });
});
