// The pure chat-history shaping helpers.
const { pickAllowedFields } = require('../../src/domain/chat/history/conversation-fields');
const { paginationOf } = require('../../src/domain/pagination');

describe('chat-history conversation fields', () => {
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
