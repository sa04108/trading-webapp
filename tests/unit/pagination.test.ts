import { describe, expect, it } from 'vitest';
import {
  pageWindow,
  selectablePageNumbers,
} from '../../src/web/lib/pagination.js';

describe('pageWindow', () => {
  it('returns the first page range', () => {
    expect(pageWindow(100, 10, 0)).toEqual({ pageCount: 10, currentPage: 0, from: 0, to: 10 });
  });

  it('returns a shortened final page range', () => {
    expect(pageWindow(95, 10, 9)).toEqual({ pageCount: 10, currentPage: 9, from: 90, to: 95 });
  });

  it('calculates one empty-list page', () => {
    expect(pageWindow(0, 10, 0)).toEqual({ pageCount: 1, currentPage: 0, from: 0, to: 0 });
  });

  it('does not add a blank final page for exact division', () => {
    expect(pageWindow(20, 10, 0).pageCount).toBe(2);
    expect(pageWindow(10, 10, 0).pageCount).toBe(1);
  });

  it('clamps a page that disappears after the list shrinks', () => {
    expect(pageWindow(15, 10, 5)).toEqual({ pageCount: 2, currentPage: 1, from: 10, to: 15 });
  });

  it('normalizes negative pages and non-positive page sizes', () => {
    expect(pageWindow(100, 10, -3).currentPage).toBe(0);
    expect(pageWindow(3, 0, 0)).toEqual({ pageCount: 3, currentPage: 0, from: 0, to: 1 });
    expect(pageWindow(3, -5, 2)).toEqual({ pageCount: 3, currentPage: 2, from: 2, to: 3 });
  });

  it('keeps a page size larger than the list to one page', () => {
    expect(pageWindow(7, 200, 0)).toEqual({ pageCount: 1, currentPage: 0, from: 0, to: 7 });
  });
});

describe('selectablePageNumbers', () => {
  it('전체 페이지가 상한 이하이면 모든 페이지 번호를 순서대로 반환한다', () => {
    expect(selectablePageNumbers(0, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(selectablePageNumbers(2, 1)).toEqual([1]);
  });

  it('매우 큰 페이지 수에서는 첫 페이지·현재 페이지 주변·마지막 페이지만 유지한다', () => {
    expect(selectablePageNumbers(49, 100, 7)).toEqual([1, 48, 49, 50, 51, 52, 100]);
    expect(selectablePageNumbers(0, 100, 7)).toEqual([1, 2, 3, 4, 5, 6, 100]);
    expect(selectablePageNumbers(99, 100, 7)).toEqual([1, 95, 96, 97, 98, 99, 100]);
  });

  it('범위를 벗어난 현재 페이지도 보정해 중복 없이 반환한다', () => {
    expect(selectablePageNumbers(-5, 20, 5)).toEqual([1, 2, 3, 4, 20]);
    expect(selectablePageNumbers(99, 20, 5)).toEqual([1, 17, 18, 19, 20]);
  });
});
