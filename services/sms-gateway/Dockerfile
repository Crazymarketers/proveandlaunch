# syntax=docker/dockerfile:1.7
# SMS gateway (SMPP server). Build context: services/sms-gateway.
#   docker build -t sms-gateway services/sms-gateway
#   docker run --rm -p 2775:2775 -e SMSGW_MODE=dev -e SMSGW_DEV_ACCOUNTS=/cfg/dev.properties \
#     -v $PWD/dev-accounts.properties:/cfg/dev.properties:ro sms-gateway
FROM eclipse-temurin:21-jdk AS build
WORKDIR /src
COPY gradlew settings.gradle.kts build.gradle.kts /src/
COPY gradle /src/gradle
RUN ./gradlew --no-daemon -q help
COPY src /src/src
# Tests run in CI (.github/workflows/sms-gateway.yml); the image build only packages.
RUN ./gradlew --no-daemon -q installDist

FROM eclipse-temurin:21-jre
COPY --from=build /src/build/install/sms-gateway /app
RUN useradd --uid 10001 --no-create-home --shell /usr/sbin/nologin smsgw
USER 10001
# Small, fixed heap for the lean one-server option (1 GB VPS); serial GC suits a small heap.
ENV JAVA_OPTS="-Xms128m -Xmx256m -XX:+UseSerialGC -XX:+ExitOnOutOfMemoryError" SMSGW_HEALTH_HOST=127.0.0.1
EXPOSE 2775
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD ["bash", "-c", "exec 3<>/dev/tcp/127.0.0.1/8275 && printf 'GET /health HTTP/1.0\\r\\n\\r\\n' >&3 && grep -q '\"status\":\"ok\"' <&3"]
ENTRYPOINT ["/app/bin/sms-gateway"]
