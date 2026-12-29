import { Injectable, CanActivate, ExecutionContext, ForbiddenException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

@Injectable()
export class IpWhitelistGuard implements CanActivate {
  private readonly logger = new Logger(IpWhitelistGuard.name);
  private readonly allowedIps: string[];

  constructor(private readonly configService: ConfigService) {
    const ips = this.configService.get<string>('PAYMENT_WEBHOOK_ALLOWED_IPS', '');
    const listed = ips.split(',').map((ip) => ip.trim()).filter((ip) => ip.length > 0);
    // Production never runs open: with no list set, fall back to Paystack's published webhook IPs
    this.allowedIps =
      listed.length || process.env.NODE_ENV !== 'production' ? listed : ['52.31.139.75', '52.49.173.169', '52.214.14.220'];
  }

  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest();
    // request.ip honours TRUST_PROXY, so only proxies we trust can set the caller's address.
    // Reading X-Forwarded-For ourselves would let any caller claim to be Paystack.
    const raw: string = request.ip || request.socket?.remoteAddress || '';
    const ip = raw.startsWith('::ffff:') ? raw.slice(7) : raw;

    const eventType = request.body?.event || 'unknown_webhook_event';

    const isAllowed = this.allowedIps.length === 0 || this.allowedIps.includes(ip); // empty = open, dev only (see constructor)

    if (!isAllowed) {
      this.logger.warn(`Rejected webhook request from unauthorized IP: ${ip} | Event: ${eventType}`);
      throw new ForbiddenException(`IP ${ip} is not authorized to call this webhook`);
    }

    this.logger.log(`Accepted webhook request from authorized IP: ${ip} | Event: ${eventType}`);
    return true;
  }
}
