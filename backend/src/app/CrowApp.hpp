#pragma once

#include "crow_all.h"
#include "middlewares/RateLimitMiddleware.hpp"
#include "middlewares/CustomCorsMiddleware.hpp"
#include "middlewares/HttpBodyLimitMiddleware.hpp"
#include "middlewares/TelemetryMiddleware.hpp"

using NanikaCrowApp = crow::App<TelemetryMiddleware, CustomCorsMiddleware, HttpBodyLimitMiddleware, RateLimitMiddleware>;
