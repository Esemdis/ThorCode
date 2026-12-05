import { describe, it, expect, vi } from 'vitest';
import { rateLimiter } from './rateLimiter';
import { ipBucket } from './clientIp';

describe('rateLimiter key validation', () => {
  it('does not log the IPv6 key warning for a keyGenerator that buckets with ipBucket', () => {
    // express-rate-limit 8 flags any keyGenerator whose source mentions req.ip
    // (ERR_ERL_KEY_GEN_IPV6), even when it already folds IPv6 to a /64. That
    // logged 24 false errors at every start, so the wrapper turns the check off.
    const keyGenIpv6SpyErr = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      rateLimiter({ keyGenerator: (req) => req.user?.id ?? ipBucket(req.ip) });
      rateLimiter();
      expect(keyGenIpv6SpyErr).not.toHaveBeenCalled();
    } finally {
      keyGenIpv6SpyErr.mockRestore();
    }
  });
});
