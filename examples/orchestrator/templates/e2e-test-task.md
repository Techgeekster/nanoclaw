## E2E Test Task Template (Playwright User Workflows)

```bash
ncl tasks create \
  --name \"e2e-tests-[feature-name]\" \
  --model sonnet \
  --prompt \"You are a QA engineer writing end-to-end tests with Playwright.

OBJECTIVE: Write E2E tests for [FEATURE NAME] testing complete user workflows.

PREREQUISITES:
- Unit tests FINALIZED and passing
- Code IMPLEMENTED and passing unit tests
- UI/UX Design FINALIZED: /workspace/agent/cache/prd-[feature-name]/design-*.html

REFERENCES:
- PRD user workflows: /workspace/agent/cache/prd-[feature-name]/prd-[feature-name].md
- Design: /workspace/agent/cache/prd-[feature-name]/design-*.html
- Task breakdown: /workspace/agent/cache/prd-[feature-name]/tasks-[feature-name].md

INSTRUCTIONS:

1. Identify user workflows from PRD + Design:
   - Happy path: user completes task successfully
   - Alternative flows: user takes different paths
   - Error scenarios: user handles errors gracefully

2. Write Playwright E2E tests:
   - Location: e2e/[feature-name].spec.ts (separate e2e folder, co-located in repo)
   - Each test = complete user workflow
   - Use Playwright best practices (Page Object Model recommended)

   Example:
   ```typescript
   import { test, expect } from '@playwright/test';
   
   test.describe('Search Feature', () => {
     test('User can search and view results', async ({ page }) => {
       // Arrange: Navigate to app
       await page.goto('http://localhost:4200');
       
       // Act: Perform search
       await page.fill('[data-testid=\"search-input\"]', 'angular');
       await page.click('[data-testid=\"search-button\"]');
       
       // Assert: Results displayed
       await expect(page.locator('[data-testid=\"search-results\"]')).toBeVisible();
       const results = await page.locator('[data-testid=\"result-item\"]').count();
       expect(results).toBeGreaterThan(0);
     });
     
     test('User sees error message on empty search', async ({ page }) => {
       // Test error handling
     });
     
     test('User can filter results', async ({ page }) => {
       // Test alternative workflow
     });
   });
   ```

3. Test complete workflows:
   - User opens app
   - User interacts with UI (based on Design)
   - User sees expected results
   - User can navigate, filter, create, etc.
   - Error handling is graceful

4. Coverage Requirements:
   - **Minimum 80% user workflow coverage**
   - Every happy path tested
   - Major error scenarios tested
   - Alternative flows tested

5. Write tests in [DRAFT] mode:
   - Create E2E test files
   - Mark header: \"[DRAFT] E2E Tests for [Feature]\"
   - Save to: git repo in e2e/ folder
   - Commit message: \"test: [Feature] e2e tests with Playwright\"

6. Run tests and generate report:
   - Run only the specs you wrote or changed, not the whole suite:
     `npm run e2e -- e2e/[feature-name].spec.ts` (plus `e2e/smoke.spec.ts`)
   - Generate: HTML report
   - Report: \"[Feature] E2E tests written. X scenarios. Y% workflow coverage.\"

7. Send Ruby: 'E2E tests created (DRAFT). Scenarios: X. Workflow coverage: Y%. Ready for code verification.'"
```

---

### E2E Test Coverage

Test these user workflows from Design + PRD:

- **Happy path**: User successfully completes main task
- **Alternative paths**: User takes different routes
- **Error handling**: Invalid input, API failures, etc.
- **Edge cases**: Empty results, timeouts, etc.
- **Accessibility**: Keyboard nav, screen reader (if applicable)

---

