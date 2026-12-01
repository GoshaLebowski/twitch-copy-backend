import { BadRequestException, Logger } from '@nestjs/common'
import { ConfigModule, ConfigService } from '@nestjs/config'
import { hash } from 'argon2'

import { DefaultArgs } from '@/prisma/generated/runtime/library'

import { Prisma, PrismaClient } from '../../../prisma/generated'

import { CATEGORIES } from './data/categories.data'
import { STREAMS } from './data/streams.data'
import { USERNAMES } from './data/users.data'

type TxClient = Omit<
    PrismaClient<Prisma.PrismaClientOptions, never, DefaultArgs>,
    '$connect' | '$disconnect' | '$on' | '$transaction' | '$use' | '$extends'
>

const TX_OPTIONS = {
    maxWait: 10_000,
    timeout: 60_000,
    isolationLevel: Prisma.TransactionIsolationLevel.Serializable
} as const

const prisma = new PrismaClient({ transactionOptions: TX_OPTIONS })

ConfigModule.forRoot()
const configService = new ConfigService()
const ownerEmail = configService.getOrThrow<string>('OWNER_EMAIL')
const ownerPassword = configService.getOrThrow<string>('OWNER_PASSWORD')
const ownerUsername = configService.getOrThrow<string>('OWNER_USERNAME')
const defaultPassword = configService.getOrThrow<string>('DEFAULT_PASSWORD')

// Убираем дубликаты (bella, Quincy, Ulysses встречаются дважды)
const UNIQUE_USERNAMES = [...new Set(USERNAMES)]

// Убираем дубли и приводим к виду, который ожидает БД
const UNIQUE_CATEGORIES = CATEGORIES

type CategoryRef = { id: string; slug: string }

/**
 * 'grand-theft-auto-v' -> 'grandTheftAutoV'
 * 'cyberpunk-2077'     -> 'cyberpunk2077'
 * 'dota-2'             -> 'dota2'
 * 'sport'              -> 'sport'
 */
function slugToStreamKey(slug: string): string {
    return slug.replace(/-([a-z0-9])/g, (_, c: string) => c.toUpperCase())
}

function getRandomCategory(categories: CategoryRef[]): CategoryRef {
    if (!categories.length) throw new Error('Нет доступных категорий')
    return categories[Math.floor(Math.random() * categories.length)]
}

function pickRandomTitle(slug: string): string {
    const key = slugToStreamKey(slug)
    const titles = (STREAMS as Record<string, string[]>)[key]
    if (!titles?.length) {
        Logger.warn(`Нет тайтлов для slug="${slug}" (ключ "${key}") — fallback`)
        return 'Стрим без названия'
    }
    return titles[Math.floor(Math.random() * titles.length)]
}

function buildUserData(username: string, passwordHash: string) {
    return {
        email: `${username}@teststream.ru`,
        password: passwordHash,
        username,
        displayName: username,
        avatar: `/channels/${username}.webp`,
        isEmailVerified: true,
        socialLinks: {
            createMany: {
                data: [
                    {
                        title: 'Telegram',
                        url: `https://t.me/${username}`,
                        position: 1
                    }
                ]
            }
        }
    } satisfies Prisma.UserCreateInput
}

function buildStreamData(
    userId: string,
    category: CategoryRef,
    username: string
) {
    return {
        title: pickRandomTitle(category.slug),
        thumbnailUrl: `/streams/${username}.webp`,
        user: { connect: { id: userId } },
        category: { connect: { id: category.id } }
    } satisfies Prisma.StreamCreateInput
}

function buildNotificationData(userId: string) {
    return {
        siteNotifications: true,
        telegramNotifications: false,
        userId
    } satisfies Prisma.NotificationSettingsUncheckedCreateInput
}

async function createUserWithStream(
    tx: TxClient,
    username: string,
    passwordHash: string,
    categories: CategoryRef[]
) {
    const randomCategory = getRandomCategory(categories)

    const createdUser = await tx.user.create({
        data: buildUserData(username, passwordHash)
    })

    await tx.stream.create({
        data: buildStreamData(
            createdUser.id,
            randomCategory,
            createdUser.username
        )
    })

    await tx.notificationSettings.create({
        data: buildNotificationData(createdUser.id)
    })

    Logger.log(
        `Пользователь "${createdUser.username}" и его стрим (${randomCategory.slug}) успешно созданы`
    )
}

async function createOwner(passwordHash: string, categories: CategoryRef[]) {
    const randomCategory = getRandomCategory(categories)

    const ownerUser = await prisma.user.create({
        data: {
            email: ownerEmail,
            password: passwordHash,
            username: ownerUsername,
            displayName: ownerUsername,
            avatar: `/channels/${ownerUsername}.webp`,
            isEmailVerified: true,
            socialLinks: {
                createMany: {
                    data: [
                        {
                            title: 'Telegram',
                            url: `https://t.me/${ownerUsername}`,
                            position: 1
                        }
                    ]
                }
            }
        }
    })

    await prisma.stream.create({
        data: buildStreamData(ownerUser.id, randomCategory, ownerUser.username)
    })

    await prisma.notificationSettings.create({
        data: buildNotificationData(ownerUser.id)
    })

    Logger.log(
        `Основной пользователь "${ownerUser.username}" и его стрим (${randomCategory.slug}) успешно созданы`
    )
}

async function main() {
    try {
        Logger.log('Начало заполнения базы данных')

        // 1. Очистка. Порядок важен из-за FK.
        await prisma.$transaction(
            [
                prisma.notificationSettings.deleteMany(),
                prisma.stream.deleteMany(),
                prisma.socialLink.deleteMany(),
                prisma.user.deleteMany(),
                prisma.category.deleteMany()
            ],
            TX_OPTIONS
        )

        // 2. Категории
        await prisma.category.createMany({ data: UNIQUE_CATEGORIES })
        const categories = await prisma.category.findMany({
            select: { id: true, slug: true }
        })
        Logger.log(`Категории успешно созданы (${categories.length})`)

        // Проверим, что для каждого slug есть тайтлы
        for (const c of categories) {
            const key = slugToStreamKey(c.slug)
            if (!(key in STREAMS)) {
                Logger.warn(
                    `Нет ключа "${key}" в STREAMS для категории "${c.slug}"`
                )
            }
        }

        // 3. Один хеш для всех дефолтных юзеров — ВНЕ транзакции
        const started = Date.now()
        const defaultPasswordHash = await hash(defaultPassword)
        Logger.log(`Хеш дефолтного пароля готов за ${Date.now() - started} ms`)

        // 4. По одной транзакции на пользователя.
        //    Таймаут/падение одного не откатывает остальных.
        let created = 0
        let skipped = 0
        for (const username of UNIQUE_USERNAMES) {
            const exists = await prisma.user.findUnique({
                where: { username },
                select: { id: true }
            })
            if (exists) {
                skipped++
                continue
            }

            const t0 = Date.now()
            await prisma.$transaction(
                tx =>
                    createUserWithStream(
                        tx,
                        username,
                        defaultPasswordHash,
                        categories
                    ),
                TX_OPTIONS
            )
            Logger.log(`[${username}] ${Date.now() - t0} ms`)
            created++
        }
        Logger.log(
            `Пользователи: создано ${created}, пропущено ${skipped} (уже были)`
        )

        // 5. Оунер
        const ownerStarted = Date.now()
        const ownerExists = await prisma.user.findUnique({
            where: { username: ownerUsername },
            select: { id: true }
        })
        if (ownerExists) {
            Logger.log(
                `Основной пользователь "${ownerUsername}" уже существует — пропуск`
            )
        } else {
            const ownerPasswordHash = await hash(ownerPassword)
            await createOwner(ownerPasswordHash, categories)
            Logger.log(
                `Основной пользователь создан за ${Date.now() - ownerStarted} ms`
            )
        }

        Logger.log('Заполнение базы данных завершено успешно')
    } catch (error) {
        Logger.error(error)
        throw new BadRequestException('Ошибка при заполнении базы данных')
    } finally {
        Logger.log('Закрытие соединения с базой данных...')
        await prisma.$disconnect()
        Logger.log('Соединение с базой данных успешно закрыто')
    }
}

void main()
