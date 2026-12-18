# test-substance

What a reviewer checks about the tests a change relies on, beyond whether they pass.

1. **Each test must be able to fail.** Flag a test that would pass whatever the code under test
   does.
2. **Two patterns to flag on sight.** A test asserting that a narrow helper does not call something
   it structurally cannot call; and a test that reimplements the unit's own logic against a mock
   instead of exercising the real component.
3. **Mock-only coverage is a gap.** When every test of a criterion runs against mocks, record it as
   a finding unless the item says why the real component cannot be exercised.
