## Unit Test Task Template (TDD - Write Tests First)

```bash
ncl tasks create \
  --name "unit-tests-[feature-name]" \
  --model sonnet \
  --prompt "You are a QA engineer writing unit tests for [FEATURE NAME] using TDD.

OBJECTIVE: Write unit tests BEFORE implementation. Tests define what code must do.

REFERENCES:
- Task breakdown: /workspace/agent/cache/prd-[feature-name]/tasks-[feature-name].md
- HLD: /workspace/agent/cache/prd-[feature-name]/hld-[feature-name].md
- PRD: /workspace/agent/cache/prd-[feature-name]/prd-[feature-name].md

INSTRUCTIONS:

1. Read task breakdown and acceptance criteria
   - Each task = one or more test files
   - Tests define what \"passing\" means

2. Frontend Unit Tests (Angular/Jasmine):
   - Location: src/[feature-name]/[component].spec.ts (co-located with code)
   - Test structure for each component/service:
     * Constructor + initialization
     * Public methods
     * Error handling
     * Edge cases
   
   Example test file: src/search/search.component.spec.ts
   ```typescript
   describe('SearchComponent', () => {
     let component: SearchComponent;
     let fixture: ComponentFixture<SearchComponent>;
     let mockSearchService: jasmine.SpyObj<SearchService>;
     
     beforeEach(() => {
       mockSearchService = jasmine.createSpyObj('SearchService', ['search']);
       // setup
     });
     
     it('should display search results when search succeeds', () => {
       // Arrange
       const results = [...];
       mockSearchService.search.and.returnValue(of(results));
       
       // Act
       component.onSearch('query');
       
       // Assert
       expect(component.results).toEqual(results);
     });
     
     it('should show error message on search failure', () => {
       // test failure case
     });
     
     // ... more tests
   });
   ```

3. Backend Unit Tests (framework-specific):
   - Location: src/[feature-name]/[module].test.ts (co-located)
   - Test coverage:
     * API endpoints (mocked database)
     * Service methods
     * Error responses
     * Validation
   
   Example structure:
   ```
   - Test GET /api/search/:query
     - Success case
     - Invalid query
     - Database error
   
   - Test Search service
     - search() returns results
     - search() handles empty results
     - search() handles DB connection failure
   ```

4. Coverage Requirements:
   - **Minimum 80% coverage** for all code paths
   - Lines: 80%+
   - Branches: 80%+
   - Functions: 80%+
   - Statements: 80%+

5. Write tests in [DRAFT] mode:
   - Create test files with full test suite
   - Mark header: \"[DRAFT] Unit Tests for [Feature]\"
   - Save to: git repo (same structure as source code)
   - Commit message: \"test: [Feature] unit tests (TDD - before implementation)\"

6. Generate coverage report:
   - Run: `npm run test:coverage` (or equivalent)
   - Generate: coverage/index.html
   - Report: \"[Feature] unit tests written. Frontend: X% coverage. Backend: Y% coverage.\"

7. Send Ruby: 'Unit tests created (DRAFT). Frontend coverage: X%. Backend coverage: Y%. Code can now implement to pass these tests.'"
```

---

### Unit Test → Code → E2E Test Workflow

```
Step 1: Unit Test task FINALIZED
├─ Tests written
├─ Coverage reports generated
└─ Tests ready for developer

Step 2: Code task
├─ Developer implements code
├─ Runs: npm test
├─ Must pass ALL unit tests
├─ Must maintain 80%+ coverage
└─ Commits with test results

Step 3: E2E Test task
├─ E2E tests written (Playwright)
├─ User workflows defined
└─ Ready for integration

Step 4: Code adjustments (if needed)
└─ Fix any E2E failures

Step 5: PR task
├─ Code review
├─ All tests pass
├─ 80%+ coverage gates merge
└─ Merged to main
```

---

