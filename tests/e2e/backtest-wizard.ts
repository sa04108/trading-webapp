import { expect, type Page } from '@playwright/test';

/** 단일 페이지 4섹션 구조에서 기간 입력 후 투자 대상(유니버스) 섹션이 표시되는지 확인한다. */
export async function advanceFromPeriod(page: Page): Promise<void> {
  await expect(page.locator('#section-target')).toBeVisible();
}
