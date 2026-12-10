import { ConflictException, Injectable, UnauthorizedException } from '@nestjs/common';
import type { User } from '@prisma/generated';
import { hash, verify } from 'argon2';



import { PrismaService } from '@/src/core/prisma/prisma.service';
import { ChangeEmailInput } from '@/src/modules/auth/account/inputs/change-email.input';
import { ChangePasswordInput } from '@/src/modules/auth/account/inputs/change-password.input';
import { CreateUserInput } from '@/src/modules/auth/account/inputs/create-user.input';
import { VerificationService } from '@/src/modules/auth/verification/verification.service';
import { ChangeNotificationsSettingsInput } from '@/src/modules/notification/inputs/change-notifications-settings.input';
import { NotificationService } from '@/src/modules/notification/notification.service';





@Injectable()
export class AccountService {
    public constructor(
        private readonly prismaService: PrismaService,
        private readonly verificationService: VerificationService,
        private readonly notificationService: NotificationService
    ) {}

    public async me(id: string) {
        return this.prismaService.user.findUnique({
            where: {
                id
            },
            include: {
                socialLinks: true,
                stream: true,
                notificationSettings: true
            }
        })
    }

    public async create(input: CreateUserInput) {
        const { username, email, password, turnstileToken: _ } = input
        const isUserNameExists = await this.prismaService.user.findUnique({
            where: { username }
        })

        if (isUserNameExists)
            throw new ConflictException('Это имя пользователя уже занято')

        const isUserEmailExists = await this.prismaService.user.findUnique({
            where: { email }
        })

        if (isUserEmailExists)
            throw new ConflictException('Это почта уже занята')

        const user = await this.prismaService.user.create({
            data: {
                username,
                email,
                password: await hash(password),
                displayName: username,
                stream: {
                    create: {
                        title: `Стрим ${username}`
                    }
                }
            }
        })

        const inputChangeNotificationsSettings: ChangeNotificationsSettingsInput =
            {
                siteNotifications: true,
                telegramNotifications: false
            }

        await this.notificationService.changeSettings(
            user,
            inputChangeNotificationsSettings
        )

        await this.verificationService.sendVerificationToken(user)

        return true
    }

    public async changeEmail(user: User, input: ChangeEmailInput) {
        const { email } = input

        await this.prismaService.user.update({
            where: {
                id: user.id
            },
            data: {
                email
            }
        })

        return true
    }

    public async changePassword(user: User, input: ChangePasswordInput) {
        const { oldPassword, newPassword } = input

        const isValidPassword = await verify(user.password, oldPassword)

        if (!isValidPassword)
            throw new UnauthorizedException('Неверный старый пароль')

        await this.prismaService.user.update({
            where: {
                id: user.id
            },
            data: {
                password: await hash(newPassword)
            }
        })

        return true
    }
}
