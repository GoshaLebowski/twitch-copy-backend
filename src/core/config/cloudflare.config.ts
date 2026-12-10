import { ConfigService } from '@nestjs/config'

export function getCloudflareConfig(configService: ConfigService) {
    return {
        secretKey: configService.getOrThrow<string>('TURNSTILE_SECRET_KEY'),
        tokenResponse: (req) => req.body?.variables?.data?.turnstileToken
    }
}
